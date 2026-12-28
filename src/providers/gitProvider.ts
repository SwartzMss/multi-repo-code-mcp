import type { AuthContext, RepoConfig } from "../types.js";

export interface GitAuthProvider {
  readonly name: "gitlab" | "github" | "static";
  /**
   * Verify the incoming user Bearer token and compute the subset of configured
   * repositories this user is allowed to read.
   * Return null if this token is not valid for this provider.
   */
  authenticate(token: string, configuredRepos: RepoConfig[]): Promise<AuthContext | null>;
}
