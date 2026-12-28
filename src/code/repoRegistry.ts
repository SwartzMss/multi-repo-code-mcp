import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { assertSafeRepoId } from "../config.js";
import type { RepoConfig, RepoMetadata } from "../types.js";

export class RepoRegistry {
  private readonly reposDir: string;
  private readonly byId = new Map<string, RepoConfig>();

  constructor(reposDir: string, configs: RepoConfig[]) {
    this.reposDir = path.resolve(reposDir);
    this.reload(configs);
  }

  /** Atomically replaces the in-memory repository catalog without restarting the server. */
  reload(configs: RepoConfig[]): void {
    this.byId.clear();
    for (const cfg of configs) {
      this.byId.set(cfg.id, cfg);
    }
  }

  getAllConfigs(): RepoConfig[] {
    return [...this.byId.values()];
  }

  getConfig(repoId: string): RepoConfig | undefined {
    return this.byId.get(repoId);
  }

  getRepoAbsPath(cfg: RepoConfig): string {
    if (cfg.localPath) {
      return path.resolve(cfg.localPath);
    }
    const safeId = assertSafeRepoId(cfg.id);
    const resolved = path.resolve(this.reposDir, ...safeId.split("/"));
    const rel = path.relative(this.reposDir, resolved);
    if (rel.startsWith("..") || path.isAbsolute(rel)) {
      throw new Error(`Repository path escapes REPOS_DIR: ${cfg.id}`);
    }
    return resolved;
  }

  getHeadSha(absPath: string): string {
    if (!fs.existsSync(path.join(absPath, ".git"))) {
      return "local";
    }
    try {
      return execFileSync("git", ["-C", absPath, "rev-parse", "--short", "HEAD"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch {
      return "unknown";
    }
  }

  getMetadata(repoId: string): RepoMetadata | undefined {
    const cfg = this.byId.get(repoId);
    if (!cfg) return undefined;
    const absPath = this.getRepoAbsPath(cfg);
    const exists = fs.existsSync(absPath);
    return {
      ...cfg,
      absPath,
      exists,
      headSha: exists ? this.getHeadSha(absPath) : "not-synced",
    };
  }
}
