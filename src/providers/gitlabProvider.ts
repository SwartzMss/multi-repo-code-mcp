import type { AuthContext, RepoConfig } from "../types.js";
import type { GitAuthProvider } from "./gitProvider.js";

interface GitLabUser {
  id: number;
  username: string;
  state?: string;
  external?: boolean;
}

interface GitLabProject {
  id: number;
  path_with_namespace: string;
  visibility?: string;
}

export interface GitLabProviderOptions {
  baseUrl: string;
  timeoutMs?: number;
  probeConcurrency?: number;
  fetchImpl?: typeof fetch;
}

const DEFAULT_GITLAB_PUBLIC_URL = "https://gitlab.com";
const GRAPHQL_BATCH_SIZE = 50;
const GRAPHQL_PROJECTS_QUERY =
  "query($paths: [ID!]!) { projects(fullPaths: $paths, first: 50) { nodes { fullPath visibility } } }";

/**
 * Extracts the HTTP(S) origin from a GitLab repository's remoteUrl when available
 * (e.g. "http://localhost:8929/root/test" -> "http://localhost:8929"), falling back to defaultBaseUrl.
 */
export function resolveGitLabRepoOrigin(repo: RepoConfig, defaultBaseUrl: string): string {
  const raw = repo.remoteUrl?.trim();
  if (raw && /^https?:\/\//i.test(raw)) {
    try {
      return new URL(raw).origin.replace(/\/+$/, "");
    } catch {
      // fall through
    }
  }
  return defaultBaseUrl.replace(/\/+$/, "");
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  const concurrency = Math.max(1, Math.min(limit, items.length));
  let idx = 0;
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      while (idx < items.length) {
        const current = items[idx++];
        await worker(current);
      }
    })
  );
}

/**
 * Authenticates users directly against GitLab (self-hosted or gitlab.com) using their
 * GitLab Personal Access Token (`read_api`) or OAuth2 Bearer token.
 *
 * Security model (single MCP endpoint, strict per-user repo isolation):
 * - Never blindly trusts cached `repo.visibility` from `repos.json` (prevents stale public/internal leaks
 *   AND avoids false denials when manually onboarded repos are actually `internal`/`public` on GitLab).
 * - Automatically resolves the exact GitLab instance origin from each repo's HTTP(S) `remoteUrl`
 *   (falling back to `GITLAB_URL`), so self-hosted GitLab instances work even across multiple origins.
 * - Step 1: Verifies active user identity via `/api/v4/user` (supports both `Bearer` and `PRIVATE-TOKEN`).
 * - Step 2: Fast-matches projects where user is a member via `/api/v4/projects?membership=true`.
 * - Step 3: Probes any remaining configured GitLab repos directly via `/api/v4/projects/:encodedPath`
 *   using the user's own token: GitLab itself returns 200 iff this user can read the repo (covering
 *   inherited group access, shared projects, `internal` visibility for non-external members, and `public`),
 *   and 404/403 otherwise. Fail-closed on upstream 5xx/network errors.
 */
export class GitLabProvider implements GitAuthProvider {
  readonly name = "gitlab" as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly probeConcurrency: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitLabProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.probeConcurrency = options.probeConcurrency ?? 8;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async authenticate(token: string, configuredRepos: RepoConfig[]): Promise<AuthContext | null> {
    const gitlabRepos = configuredRepos.filter((r) => r.provider === "gitlab");

    // Group configured GitLab repos by their GitLab instance origin
    const reposByOrigin = new Map<string, RepoConfig[]>();
    for (const repo of gitlabRepos) {
      const origin = resolveGitLabRepoOrigin(repo, this.baseUrl);
      const list = reposByOrigin.get(origin) ?? [];
      list.push(repo);
      reposByOrigin.set(origin, list);
    }

    // Build ordered candidate GitLab origins to authenticate against:
    // - If GITLAB_URL was explicitly customized (not default gitlab.com), prioritize it.
    // - Include every distinct origin referenced by configured GitLab repos.
    // - Never probe public https://gitlab.com unnecessarily when all repos live on self-hosted GitLab.
    const candidateOrigins: string[] = [];
    const repoOrigins = [...reposByOrigin.keys()];
    if (this.baseUrl !== DEFAULT_GITLAB_PUBLIC_URL) {
      candidateOrigins.push(this.baseUrl);
    }
    for (const o of repoOrigins) {
      if (!candidateOrigins.includes(o)) candidateOrigins.push(o);
    }
    if (candidateOrigins.length === 0) {
      candidateOrigins.push(this.baseUrl);
    }

    let authenticatedUser: GitLabUser | null = null;
    const allowedRepos = new Set<string>();

    for (const origin of candidateOrigins) {
      let authCheck: { user: GitLabUser; usePrivateToken: boolean } | null;
      try {
        authCheck = await this.fetchCurrentUser(origin, token);
      } catch {
        continue;
      }
      if (!authCheck) continue;

      const { user, usePrivateToken } = authCheck;
      if (user.state && user.state !== "active") {
        return null;
      }
      if (!authenticatedUser) {
        authenticatedUser = user;
      }

      const originRepos = reposByOrigin.get(origin) ?? [];
      if (originRepos.length === 0) {
        continue;
      }

      // Fast path (O(1) requests): batch-verify up to 50 repos per HTTP call via GitLab GraphQL.
      // Automatically falls back to REST (membership=true + per-project probe) on older GitLab instances.
      const graphqlAllowed = await this.batchCheckAccessibleViaGraphql(
        origin,
        token,
        usePrivateToken,
        originRepos,
        Boolean(user.external)
      );

      if (graphqlAllowed !== null) {
        for (const repo of originRepos) {
          const key = (repo.providerPath ?? repo.id).toLowerCase();
          if (graphqlAllowed.has(key)) {
            allowedRepos.add(repo.id);
          }
        }
        continue;
      }

      const membershipPaths = await this.fetchAccessibleProjectPaths(origin, token, usePrivateToken);
      const unverifiedRepos: RepoConfig[] = [];

      for (const repo of originRepos) {
        const key = (repo.providerPath ?? repo.id).toLowerCase();
        if (membershipPaths.has(key)) {
          allowedRepos.add(repo.id);
        } else {
          unverifiedRepos.push(repo);
        }
      }

      // Probe remaining configured repos directly against GitLab with the user's own token
      // to accurately honor internal/public/shared/inherited permissions without trusting stale config.
      if (unverifiedRepos.length > 0) {
        await runWithConcurrency(unverifiedRepos, this.probeConcurrency, async (repo) => {
          const canRead = await this.canAccessProject(origin, token, usePrivateToken, repo, Boolean(user.external));
          if (canRead) {
            allowedRepos.add(repo.id);
          }
        });
      }
    }

    if (!authenticatedUser) {
      return null;
    }

    for (const repo of configuredRepos) {
      if (repo.provider === "local" && repo.visibility === "public") {
        allowedRepos.add(repo.id);
      }
    }

    return {
      userId: `gitlab:${authenticatedUser.id}`,
      username: authenticatedUser.username,
      provider: "gitlab",
      allowedRepos,
    };
  }

  private buildHeaders(token: string, usePrivateToken: boolean): Record<string, string> {
    return usePrivateToken
      ? { "PRIVATE-TOKEN": token, Accept: "application/json" }
      : { Authorization: `Bearer ${token}`, Accept: "application/json" };
  }

  private async fetchWithTimeout(url: string, headers: Record<string, string>): Promise<Response> {
    return this.fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private async fetchCurrentUser(
    origin: string,
    token: string
  ): Promise<{ user: GitLabUser; usePrivateToken: boolean } | null> {
    const url = `${origin}/api/v4/user`;
    let usePrivateToken = false;
    let res = await this.fetchWithTimeout(url, this.buildHeaders(token, false));

    // Compatibility fallback for older self-hosted GitLab PATs that require PRIVATE-TOKEN
    if (res.status === 401) {
      usePrivateToken = true;
      res = await this.fetchWithTimeout(url, this.buildHeaders(token, true));
    }

    if (!res.ok) return null;
    const user = (await res.json()) as GitLabUser;
    if (!user || typeof user.id !== "number") return null;
    return { user, usePrivateToken };
  }

  private async fetchAccessibleProjectPaths(
    origin: string,
    token: string,
    initialPrivateToken: boolean
  ): Promise<Set<string>> {
    const paths = new Set<string>();
    const perPage = 100;
    let page = 1;
    let usePrivateToken = initialPrivateToken;

    while (page <= 20) {
      const url = `${origin}/api/v4/projects?membership=true&simple=true&per_page=${perPage}&page=${page}`;
      let res = await this.fetchWithTimeout(url, this.buildHeaders(token, usePrivateToken));

      if (res.status === 401 && !usePrivateToken) {
        usePrivateToken = true;
        res = await this.fetchWithTimeout(url, this.buildHeaders(token, true));
      }

      // Throw on upstream API errors so we never cache a partial/broken ACL snapshot
      if (!res.ok) {
        throw new Error(`GitLab projects query failed (${res.status})`);
      }

      const items = (await res.json()) as GitLabProject[];
      if (Array.isArray(items)) {
        for (const item of items) {
          if (item.path_with_namespace) {
            paths.add(item.path_with_namespace.toLowerCase());
          }
        }
      }

      const nextPageHeader = res.headers.get("x-next-page");
      const nextPage = nextPageHeader ? Number(nextPageHeader) : NaN;
      if (!Number.isFinite(nextPage) || nextPage <= page || !Array.isArray(items) || items.length < perPage) {
        break;
      }
      page = nextPage;
    }

    return paths;
  }

  /**
   * Batch-verifies repository read permissions in O(N/50) HTTP requests using GitLab GraphQL
   * `projects(fullPaths: [...])`. GitLab natively omits any project the token cannot read.
   * Returns `null` if GraphQL is unavailable or unsupported so caller seamlessly falls back to REST.
   */
  private async batchCheckAccessibleViaGraphql(
    origin: string,
    token: string,
    usePrivateToken: boolean,
    repos: RepoConfig[],
    isExternalUser: boolean
  ): Promise<Set<string> | null> {
    const allowed = new Set<string>();
    const paths = repos.map((r) => (r.providerPath ?? r.id).trim().replace(/^\/+|\/+$/g, ""));

    for (let i = 0; i < paths.length; i += GRAPHQL_BATCH_SIZE) {
      const chunk = paths.slice(i, i + GRAPHQL_BATCH_SIZE);
      try {
        const res = await this.fetchImpl(`${origin}/api/graphql`, {
          method: "POST",
          headers: {
            ...this.buildHeaders(token, usePrivateToken),
            "Content-Type": "application/json",
          },
          body: JSON.stringify({
            query: GRAPHQL_PROJECTS_QUERY,
            variables: { paths: chunk },
          }),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (!res.ok) {
          return null;
        }
        const payload = (await res.json()) as {
          data?: { projects?: { nodes?: Array<{ fullPath?: string; visibility?: string }> } };
          errors?: unknown[];
        };
        if (payload.errors && payload.errors.length > 0) {
          return null;
        }
        const nodes = payload.data?.projects?.nodes;
        if (!Array.isArray(nodes)) {
          return null;
        }
        for (const node of nodes) {
          if (!node?.fullPath) continue;
          if (isExternalUser && (node.visibility ?? "").toLowerCase() === "internal") {
            continue;
          }
          allowed.add(node.fullPath.toLowerCase());
        }
      } catch {
        return null;
      }
    }

    return allowed;
  }

  /**
   * Direct single-project GitLab ACL probe (`GET /api/v4/projects/:urlEncodedPath?simple=true`).
   * GitLab enforces all project/group/visibility/external-user rules natively and returns:
   * - 200 OK with project metadata if this token has read permission
   * - 404 / 403 if this token cannot access the project
   */
  private async canAccessProject(
    origin: string,
    token: string,
    usePrivateToken: boolean,
    repo: RepoConfig,
    isExternalUser: boolean
  ): Promise<boolean> {
    const targetPath = (repo.providerPath ?? repo.id).trim().replace(/^\/+|\/+$/g, "");
    const encoded = encodeURIComponent(targetPath);
    const url = `${origin}/api/v4/projects/${encoded}?simple=true`;

    const res = await this.fetchWithTimeout(url, this.buildHeaders(token, usePrivateToken));
    if (res.status === 404 || res.status === 403 || res.status === 401) {
      return false;
    }
    if (!res.ok) {
      throw new Error(`GitLab project access probe failed for ${targetPath} (${res.status})`);
    }

    const body = (await res.json()) as GitLabProject | GitLabProject[];
    if (Array.isArray(body) || !body || typeof body !== "object") {
      return false;
    }
    if (body.path_with_namespace && body.path_with_namespace.toLowerCase() !== targetPath.toLowerCase()) {
      return false;
    }
    // Defense-in-depth: never grant internal projects to external users even if a proxy/mock misreports
    if (isExternalUser && body.visibility === "internal") {
      return false;
    }
    return true;
  }
}
