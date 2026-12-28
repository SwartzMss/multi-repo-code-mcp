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
  fetchImpl?: typeof fetch;
}

/**
 * Authenticates users against a GitLab instance (self-hosted or gitlab.com)
 * using either an OAuth2 Bearer token or a Personal Access Token (read_api).
 *
 * Security model:
 * - The user's token is ONLY used to resolve identity + readable project list.
 * - External GitLab users (user.external === true) are NOT granted implicit access to "internal" repos.
 * - Repository cloning/indexing runs separately with a read-only deploy token.
 */
export class GitLabProvider implements GitAuthProvider {
  readonly name = "gitlab" as const;
  private readonly baseUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitLabProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async authenticate(token: string, configuredRepos: RepoConfig[]): Promise<AuthContext | null> {
    const user = await this.fetchCurrentUser(token);
    if (!user || (user.state && user.state !== "active")) {
      return null;
    }

    const gitlabRepos = configuredRepos.filter((r) => r.provider === "gitlab");
    const allowedRepos = new Set<string>();
    const isExternalUser = Boolean(user.external);

    // Public repos are visible to all authenticated users; internal repos only to non-external members
    for (const repo of gitlabRepos) {
      if (repo.visibility === "public" || (repo.visibility === "internal" && !isExternalUser)) {
        allowedRepos.add(repo.id);
      }
    }

    for (const repo of configuredRepos) {
      if (repo.provider === "local" && repo.visibility === "public") {
        allowedRepos.add(repo.id);
      }
    }

    const remainingByPath = new Map<string, RepoConfig>();
    for (const repo of gitlabRepos) {
      if (!allowedRepos.has(repo.id)) {
        const key = (repo.providerPath ?? repo.id).toLowerCase();
        remainingByPath.set(key, repo);
      }
    }

    if (remainingByPath.size > 0) {
      const accessiblePaths = await this.fetchAccessibleProjectPaths(token);
      for (const [providerPathLower, repo] of remainingByPath.entries()) {
        if (accessiblePaths.has(providerPathLower)) {
          allowedRepos.add(repo.id);
        }
      }
    }

    return {
      userId: `gitlab:${user.id}`,
      username: user.username,
      provider: "gitlab",
      allowedRepos,
    };
  }

  private buildHeaders(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
  }

  private async fetchWithTimeout(url: string, headers: Record<string, string>): Promise<Response> {
    return this.fetchImpl(url, {
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private async fetchCurrentUser(token: string): Promise<GitLabUser | null> {
    const url = `${this.baseUrl}/api/v4/user`;
    let res = await this.fetchWithTimeout(url, this.buildHeaders(token));

    // Compatibility fallback for older self-hosted GitLab PATs
    if (res.status === 401) {
      res = await this.fetchWithTimeout(url, {
        "PRIVATE-TOKEN": token,
        Accept: "application/json",
      });
    }

    if (!res.ok) return null;
    return (await res.json()) as GitLabUser;
  }

  private async fetchAccessibleProjectPaths(token: string): Promise<Set<string>> {
    const paths = new Set<string>();
    const perPage = 100;
    let page = 1;
    let usePrivateTokenHeader = false;

    while (page <= 20) {
      const url = `${this.baseUrl}/api/v4/projects?membership=true&simple=true&per_page=${perPage}&page=${page}`;
      let res = await this.fetchWithTimeout(
        url,
        usePrivateTokenHeader
          ? { "PRIVATE-TOKEN": token, Accept: "application/json" }
          : this.buildHeaders(token)
      );

      if (res.status === 401 && !usePrivateTokenHeader) {
        usePrivateTokenHeader = true;
        res = await this.fetchWithTimeout(url, {
          "PRIVATE-TOKEN": token,
          Accept: "application/json",
        });
      }

      // Throw on upstream API errors so we never cache a partial/broken ACL snapshot
      if (!res.ok) {
        throw new Error(`GitLab projects query failed (${res.status})`);
      }

      const items = (await res.json()) as GitLabProject[];
      for (const item of items) {
        if (item.path_with_namespace) {
          paths.add(item.path_with_namespace.toLowerCase());
        }
      }

      const nextPageHeader = res.headers.get("x-next-page");
      const nextPage = nextPageHeader ? Number(nextPageHeader) : NaN;
      if (!Number.isFinite(nextPage) || nextPage <= page || items.length < perPage) break;
      page = nextPage;
    }

    return paths;
  }
}
