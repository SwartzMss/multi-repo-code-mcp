import type { AuthContext, RepoConfig } from "../types.js";
import type { GitAuthProvider } from "./gitProvider.js";

interface GitHubUser {
  id: number;
  login: string;
}

interface GitHubRepo {
  full_name: string;
  permissions?: {
    pull?: boolean;
  };
}

export interface GitHubProviderOptions {
  apiUrl: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

/**
 * Authenticates users against GitHub.com or GitHub Enterprise Server
 * using an OAuth token or read-only PAT.
 */
export class GitHubProvider implements GitAuthProvider {
  readonly name = "github" as const;
  private readonly apiUrl: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GitHubProviderOptions) {
    this.apiUrl = options.apiUrl.replace(/\/+$/, "");
    this.timeoutMs = options.timeoutMs ?? 10_000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async authenticate(token: string, configuredRepos: RepoConfig[]): Promise<AuthContext | null> {
    const userRes = await this.fetchImpl(`${this.apiUrl}/user`, {
      headers: this.headers(token),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!userRes.ok) return null;
    const user = (await userRes.json()) as GitHubUser;

    const githubRepos = configuredRepos.filter((r) => r.provider === "github");
    const allowedRepos = new Set<string>();

    for (const repo of githubRepos) {
      if (repo.visibility === "public") {
        allowedRepos.add(repo.id);
      }
    }
    for (const repo of configuredRepos) {
      if (repo.provider === "local" && repo.visibility === "public") {
        allowedRepos.add(repo.id);
      }
    }

    const remainingByPath = new Map<string, RepoConfig>();
    for (const repo of githubRepos) {
      if (!allowedRepos.has(repo.id)) {
        remainingByPath.set((repo.providerPath ?? repo.id).toLowerCase(), repo);
      }
    }

    if (remainingByPath.size > 0) {
      const accessible = await this.fetchAccessibleRepos(token);
      for (const [fullNameLower, repo] of remainingByPath.entries()) {
        if (accessible.has(fullNameLower)) {
          allowedRepos.add(repo.id);
        }
      }
    }

    return {
      userId: `github:${user.id}`,
      username: user.login,
      provider: "github",
      allowedRepos,
    };
  }

  private headers(token: string): Record<string, string> {
    return {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "multi-repo-code-mcp",
    };
  }

  private async fetchAccessibleRepos(token: string): Promise<Set<string>> {
    const names = new Set<string>();
    const perPage = 100;
    let page = 1;

    while (page <= 20) {
      const url = `${this.apiUrl}/user/repos?per_page=${perPage}&page=${page}&affiliation=owner,collaborator,organization_member`;
      const res = await this.fetchImpl(url, {
        headers: this.headers(token),
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      if (!res.ok) {
        throw new Error(`GitHub repos query failed (${res.status})`);
      }

      const items = (await res.json()) as GitHubRepo[];
      for (const item of items) {
        if (item.full_name && item.permissions?.pull !== false) {
          names.add(item.full_name.toLowerCase());
        }
      }

      if (items.length < perPage) break;
      page += 1;
    }

    return names;
  }
}
