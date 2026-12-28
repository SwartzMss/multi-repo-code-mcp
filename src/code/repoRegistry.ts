import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { assertSafeRepoId } from "../config.js";
import type { GitBranchInfo, RepoConfig, RepoMetadata } from "../types.js";
import { listGitBranchesAsync } from "./gitObjects.js";

const execFileAsync = promisify(execFile);

interface CachedGitState {
  exists: boolean;
  headSha: string;
  branches?: GitBranchInfo[];
  expiresAt: number;
}

/**
 * Repository catalog with TTL-cached async Git HEAD & branch snapshots.
 * Eliminates synchronous `execFileSync` git forks on hot `/mcp` and `/admin` paths.
 */
export class RepoRegistry {
  private readonly reposDir: string;
  private readonly byId = new Map<string, RepoConfig>();
  private readonly gitCache = new Map<string, CachedGitState>();
  private readonly inFlightMeta = new Map<string, Promise<RepoMetadata>>();
  private readonly inFlightBranches = new Map<string, Promise<GitBranchInfo[]>>();
  private readonly cacheTtlMs: number;

  constructor(reposDir: string, configs: RepoConfig[], cacheTtlMs = 30_000) {
    this.reposDir = path.resolve(reposDir);
    this.cacheTtlMs = cacheTtlMs;
    this.reload(configs);
  }

  /** Atomically replaces the in-memory repository catalog without restarting the server. */
  reload(configs: RepoConfig[]): void {
    this.byId.clear();
    this.gitCache.clear();
    for (const cfg of configs) {
      this.byId.set(cfg.id, cfg);
    }
  }

  /** Invalidates cached HEAD SHA & branch snapshots (called after refresh jobs or webhooks). */
  invalidateCache(repoId?: string): void {
    if (repoId) {
      this.gitCache.delete(repoId);
    } else {
      this.gitCache.clear();
    }
  }

  getAllConfigs(): RepoConfig[] {
    return [...this.byId.values()];
  }

  getConfig(repoId: string): RepoConfig | undefined {
    return this.byId.get(repoId);
  }

  getDefaultBranchMap(): Map<string, string> {
    const out = new Map<string, string>();
    for (const cfg of this.byId.values()) {
      out.set(cfg.id, cfg.defaultBranch ?? "main");
    }
    return out;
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

  async getHeadShaAsync(absPath: string): Promise<string> {
    if (!fs.existsSync(path.join(absPath, ".git"))) {
      return "local";
    }
    try {
      const { stdout } = await execFileAsync("git", ["-C", absPath, "rev-parse", "--short", "HEAD"], {
        timeout: 5_000,
      });
      return stdout.trim() || "unknown";
    } catch {
      return "unknown";
    }
  }

  /**
   * Non-blocking, cached, Singleflight-deduplicated metadata lookup for hot request paths.
   */
  async getMetadataAsync(repoId: string): Promise<RepoMetadata | undefined> {
    const cfg = this.byId.get(repoId);
    if (!cfg) return undefined;
    const absPath = this.getRepoAbsPath(cfg);

    const cached = this.gitCache.get(repoId);
    if (cached && Date.now() < cached.expiresAt) {
      return {
        ...cfg,
        absPath,
        exists: cached.exists,
        headSha: cached.headSha,
      };
    }

    const pending = this.inFlightMeta.get(repoId);
    if (pending) return pending;

    const promise = (async (): Promise<RepoMetadata> => {
      const exists = fs.existsSync(absPath);
      const headSha = exists ? await this.getHeadShaAsync(absPath) : "not-synced";
      const prev = this.gitCache.get(repoId);
      this.gitCache.set(repoId, {
        exists,
        headSha,
        branches: prev?.headSha === headSha ? prev.branches : undefined,
        expiresAt: Date.now() + this.cacheTtlMs,
      });
      return { ...cfg, absPath, exists, headSha };
    })();

    this.inFlightMeta.set(repoId, promise);
    try {
      return await promise;
    } finally {
      this.inFlightMeta.delete(repoId);
    }
  }

  /**
   * Non-blocking, cached branch listing per repository (avoids forking `git for-each-ref` on every request).
   */
  async getBranchesAsync(repoId: string): Promise<GitBranchInfo[]> {
    const meta = await this.getMetadataAsync(repoId);
    if (!meta || !meta.exists) return [];

    const cached = this.gitCache.get(repoId);
    if (cached?.branches && Date.now() < cached.expiresAt) {
      return cached.branches;
    }

    const pending = this.inFlightBranches.get(repoId);
    if (pending) return pending;

    const promise = (async () => {
      const branches = await listGitBranchesAsync(meta.absPath, meta.defaultBranch ?? "main");
      const entry = this.gitCache.get(repoId);
      this.gitCache.set(repoId, {
        exists: meta.exists,
        headSha: meta.headSha,
        branches,
        expiresAt: entry?.expiresAt ?? Date.now() + this.cacheTtlMs,
      });
      return branches;
    })();

    this.inFlightBranches.set(repoId, promise);
    try {
      return await promise;
    } finally {
      this.inFlightBranches.delete(repoId);
    }
  }

  /** Synchronous helper kept for CLI scripts and legacy callers. */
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
    const cached = this.gitCache.get(repoId);
    if (cached && Date.now() < cached.expiresAt) {
      return { ...cfg, absPath, exists: cached.exists, headSha: cached.headSha };
    }
    const exists = fs.existsSync(absPath);
    const headSha = exists ? this.getHeadSha(absPath) : "not-synced";
    this.gitCache.set(repoId, { exists, headSha, expiresAt: Date.now() + this.cacheTtlMs });
    return { ...cfg, absPath, exists, headSha };
  }
}
