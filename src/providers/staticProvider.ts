import crypto from "node:crypto";
import type { StaticTokenRule } from "../config.js";
import type { AuthContext, RepoConfig } from "../types.js";
import type { GitAuthProvider } from "./gitProvider.js";

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Static token -> repo list provider for local development, CI tests,
 * or simple internal API key setups.
 */
export class StaticAuthProvider implements GitAuthProvider {
  readonly name = "static" as const;
  private readonly rules: StaticTokenRule[];

  constructor(rules: StaticTokenRule[]) {
    this.rules = rules;
  }

  async authenticate(token: string, configuredRepos: RepoConfig[]): Promise<AuthContext | null> {
    const matched = this.rules.find((r) => safeEqual(r.token, token));
    if (!matched) return null;

    const allIds = new Set(configuredRepos.map((r) => r.id));
    const allowedRepos = new Set<string>();

    if (matched.repos.includes("*")) {
      for (const id of allIds) allowedRepos.add(id);
    } else {
      for (const id of matched.repos) {
        if (allIds.has(id)) allowedRepos.add(id);
      }
    }

    return {
      userId: matched.userId,
      username: matched.username ?? matched.userId,
      provider: "static",
      allowedRepos,
    };
  }
}
