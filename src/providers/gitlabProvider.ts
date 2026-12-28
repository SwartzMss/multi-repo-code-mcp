import type { AuthContext, RepoConfig } from "../types.js";
import type { GitAuthProvider } from "./gitProvider.js";

interface GitLabUser {
  id: number;
  username: string;
  state?: string;
}

interface GitLabProject {
  id: number;
  path_with_namespace: string;
  visibility?: string;
}

export interface GitLabProviderOptions {
  baseUrl: string;
  fetchImpl?: typeof fetch;
}

/**
 * Authenticates users against a GitLab instance (self-hosted or gitlab.com)
 * using either an OAuth2 Bearer token or a Personal Access Token (read_api).
 *
 * Security model:
 * - The user's token is ONLY used to resolve identity + readable project list.
 * - Repository cloning/indexing runs separately with a read-only deploy token.
 */
export class GitLabProvider implements GitAuthProvider {
  readonly name = "gitlab" as const;
  private readonly baseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitLabProviderOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async authenticate(token: string, configuredRepos: RepoConfig[]): Promise<AuthContext | null> {
    const user = await this.fetchCurrentUser(token);
    if (!user || (user.state && user.state !== "active")) {
      return null;
    }

    const gitlabRepos = configuredRepos.filter((r) => r.provider === "gitlab");
    const allowedRepos = new Set<string>();

    // Public/internal repos configured on this GitLab instance are visible to any active authenticated GitLab user
    for (const repo of gitlabRepos) {
      if (repo.visibility === "public" || repo.visibility === "internal") {
        allowedRepos.add(repo.id);
      }
    }

    // Also include local public repos if any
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
    // GitLab supports Authorization: Bearer for OAuth tokens & PATs (GitLab 15+);
    // PRIVATE-TOKEN header is only needed if an older GitLab rejects Bearer for PATs.
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/json",
    };
  }

  private async fetchCurrentUser(token: string): Promise<GitLabUser | null> {
    const url = `${this.baseUrl}/api/v4/user`;
    let res = await this.fetchImpl(url, { headers: this.buildHeaders(token) });

    // Compatibility fallback for older self-hosted GitLab PATs
    if (res.status === 401) {
      res = await this.fetchImpl(url, {
        headers: { "PRIVATE-TOKEN": token, Accept: "application/json" },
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
      let res = await this.fetchImpl(url, {
        headers: usePrivateTokenHeader
          ? { "PRIVATE-TOKEN": token, Accept: "application/json" }
          : this.buildHeaders(token),
      });

      if (res.status === 401 && !usePrivateTokenHeader) {
        usePrivateTokenHeader = true;
        res = await this.fetchImpl(url, {
          headers: { "PRIVATE-TOKEN": token, Accept: "application/json" },
        });
      }

      if (!res.ok) break;
      const items = (await res.json()) as GitLabProject[];
      for (const item of items) {
        if (item.path_with_namespace) {
          paths.add(item.path_with_namespace.toLowerCase());
        }
      }

      const nextPage = res.headers.get("x-next-page");
      if (!nextPage || items.length < perPage) break;
      page = Number(nextPage);
    }

    return paths;
  }
}
