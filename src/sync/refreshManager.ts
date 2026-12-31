import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { LruCache } from "../cache/lruCache.js";
import type { CallGraphStore } from "../code/callGraph.js";
import { resolveTrackedBranchesAsync } from "../code/gitObjects.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import { writeReposConfigAtomic, type AppConfig } from "../config.js";
import type { GitCredentialsStore } from "../storage/gitCredentialsStore.js";
import type { GitBranchInfo, L1SyncMode, RefreshJobProgress, SystemSettings } from "../types.js";
import { fetchRemoteRepoVisibility, syncRepository } from "./gitSync.js";
import type { RefreshWorkerInput, RefreshWorkerMessage } from "./refreshWorker.js";

export interface RefreshManagerEvents {
  progress: (job: RefreshJobProgress) => void;
  job_finished: (job: RefreshJobProgress) => void;
  repos_changed: () => void;
}

export interface RefreshManagerOptions {
  contentCache?: LruCache<unknown>;
  gitCredentialsStore?: GitCredentialsStore;
  workerScriptPath?: string;
}

/**
 * Orchestrates per-repo multi-branch Git sync + code knowledge/call-graph refresh
 * using isolated Node worker_threads (when running compiled JS) so `/mcp` and `/admin`
 * event loops stay completely unblocked even under heavy 50-repo multi-branch indexing.
 */
export class RefreshManager extends EventEmitter {
  private readonly registry: RepoRegistry;
  private readonly callGraphStore: CallGraphStore;
  private readonly config: AppConfig;
  private readonly contentCache?: LruCache<unknown>;
  private readonly gitCredentialsStore?: GitCredentialsStore;
  private readonly workerScriptPath?: string;
  private readonly activeJobs = new Map<string, RefreshJobProgress>();
  private readonly activeWorkers = new Set<Worker>();
  private readonly lastJobByRepo = new Map<string, RefreshJobProgress>();
  private readonly recentJobs: RefreshJobProgress[] = [];
  private scheduleMode: L1SyncMode = "manual";
  private scheduleMinutes = 0;
  private dailyTime = "02:30";
  private lastDailyRunDate: string | undefined;
  private gitFetchDepth = 1;
  private scheduleTimer: NodeJS.Timeout | undefined;
  private nextScheduledAt: string | undefined;

  constructor(
    registry: RepoRegistry,
    callGraphStore: CallGraphStore,
    config: AppConfig,
    options: RefreshManagerOptions = {}
  ) {
    super();
    this.registry = registry;
    this.callGraphStore = callGraphStore;
    this.config = config;
    this.contentCache = options.contentCache;
    this.gitCredentialsStore = options.gitCredentialsStore;
    this.workerScriptPath = options.workerScriptPath;
    this.gitFetchDepth = Math.max(1, Math.min(config.gitFetchDepth || 1, 500));
    if (config.refreshIntervalMinutes > 0) {
      this.setScheduleMinutes(config.refreshIntervalMinutes);
    }
  }

  getScheduleInfo(): {
    mode: L1SyncMode;
    intervalMinutes: number;
    dailyTime: string;
    gitFetchDepth: number;
    nextRunAt?: string;
  } {
    return {
      mode: this.scheduleMode,
      intervalMinutes: this.scheduleMinutes,
      dailyTime: this.dailyTime,
      gitFetchDepth: this.gitFetchDepth,
      nextRunAt:
        this.scheduleMode === "daily"
          ? this.computeNextDailyRunIso(new Date())
          : this.nextScheduledAt,
    };
  }

  private computeNextDailyRunIso(now: Date): string {
    const [hh, mm] = this.dailyTime.split(":").map(Number);
    const next = new Date(
      now.getFullYear(),
      now.getMonth(),
      now.getDate(),
      hh || 0,
      mm || 0,
      0,
      0
    );
    if (next.getTime() <= now.getTime()) {
      next.setDate(next.getDate() + 1);
    }
    return next.toISOString();
  }

  applySchedule(settings: Pick<SystemSettings, "l1SyncMode" | "l1IntervalMinutes" | "l1DailyTime" | "gitFetchDepth">): void {
    this.gitFetchDepth = Math.max(1, Math.min(Math.floor(settings.gitFetchDepth || 1), 500));
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    this.nextScheduledAt = undefined;

    if (settings.l1SyncMode === "interval") {
      this.setScheduleMinutes(settings.l1IntervalMinutes);
      return;
    }

    if (settings.l1SyncMode === "daily") {
      this.scheduleMode = "daily";
      this.scheduleMinutes = 0;
      const nextTime = settings.l1DailyTime?.trim() || "02:30";
      if (nextTime !== this.dailyTime) {
        this.lastDailyRunDate = undefined;
      }
      this.dailyTime = nextTime;
      this.nextScheduledAt = this.computeNextDailyRunIso(new Date());
      this.scheduleTimer = setInterval(() => {
        try {
          this.runDueDailySync(new Date());
        } catch {
          // ignore timer error
        }
      }, 30_000);
      this.scheduleTimer.unref();
      return;
    }

    // "manual" mode (or driven by SCIP import linkage)
    this.scheduleMode = "manual";
    this.scheduleMinutes = 0;
  }

  /**
   * Checks if daily L1 sync is due for `now`'s local HH:MM and triggers `refreshAll` once per calendar day.
   */
  runDueDailySync(now: Date = new Date()): boolean {
    if (this.scheduleMode !== "daily" || !this.dailyTime) return false;
    const pad = (n: number) => String(n).padStart(2, "0");
    const ymd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
    const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
    if (hm !== this.dailyTime || this.lastDailyRunDate === ymd) {
      return false;
    }
    this.lastDailyRunDate = ymd;
    this.nextScheduledAt = this.computeNextDailyRunIso(new Date(now.getTime() + 60_000));
    void this.refreshAll({ trigger: "scheduled", force: false }).catch(() => {});
    return true;
  }

  setScheduleMinutes(minutes: number): void {
    const clean = Math.max(0, Math.min(Math.floor(minutes), 24 * 60));
    this.scheduleMinutes = clean;
    this.scheduleMode = clean > 0 ? "interval" : "manual";
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    this.nextScheduledAt = undefined;

    if (clean > 0) {
      const intervalMs = clean * 60 * 1000;
      this.nextScheduledAt = new Date(Date.now() + intervalMs).toISOString();
      this.scheduleTimer = setInterval(() => {
        this.nextScheduledAt = new Date(Date.now() + intervalMs).toISOString();
        void this.refreshAll({ trigger: "scheduled", force: false });
      }, intervalMs);
      this.scheduleTimer.unref();
    }
  }

  stop(): void {
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
    for (const worker of this.activeWorkers) {
      void worker.terminate();
    }
    this.activeWorkers.clear();
  }

  getActiveJob(repoId: string): RefreshJobProgress | undefined {
    return this.activeJobs.get(repoId);
  }

  getLatestJob(repoId: string): RefreshJobProgress | undefined {
    return this.activeJobs.get(repoId) ?? this.lastJobByRepo.get(repoId);
  }

  getRecentJobs(limit = 30): RefreshJobProgress[] {
    return this.recentJobs.slice(0, limit);
  }

  getActiveJobCount(): number {
    return this.activeJobs.size;
  }

  notifyReposChanged(): void {
    this.emit("repos_changed");
  }

  removeRepo(repoId: string): void {
    this.lastJobByRepo.delete(repoId);
    const idx = this.recentJobs.findIndex((j) => j.repoId === repoId);
    if (idx >= 0) this.recentJobs.splice(idx, 1);
  }

  private resolveWorkerScript(): string | URL | undefined {
    if (this.workerScriptPath) {
      const resolved = path.resolve(this.workerScriptPath);
      return fs.existsSync(resolved) ? resolved : undefined;
    }
    // In compiled `dist/sync/refreshManager.js`, sibling `refreshWorker.js` exists and runs in Worker thread.
    // When running raw TypeScript (Vitest/tsx), sibling `.js` does not exist so we fall back to async indexing.
    try {
      const sibling = new URL("./refreshWorker.js", import.meta.url);
      if (fs.existsSync(sibling)) {
        return sibling;
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  private runBranchesInWorker(
    workerScript: string | URL,
    job: RefreshJobProgress,
    repoId: string,
    repoRoot: string,
    branches: GitBranchInfo[]
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const workerData: RefreshWorkerInput = {
        dbPath: this.callGraphStore.dbPath,
        repoId,
        repoRoot,
        branches,
        force: job.force,
      };

      const worker = new Worker(workerScript, { workerData });
      this.activeWorkers.add(worker);
      let settled = false;
      const WORKER_TIMEOUT_MS = 15 * 60_000;

      const finish = (err?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        this.activeWorkers.delete(worker);
        if (err) reject(err);
        else resolve();
      };

      const timeoutTimer = setTimeout(() => {
        void worker.terminate();
        finish(new Error(`分支解析 Worker 执行超时（超过 ${Math.round(WORKER_TIMEOUT_MS / 60_000)} 分钟）`));
      }, WORKER_TIMEOUT_MS);
      timeoutTimer.unref();

      worker.on("message", (msg: RefreshWorkerMessage) => {
        if (msg.type === "branch_start") {
          job.currentBranch = msg.branch.name;
          job.processedFiles = 0;
          job.totalFiles = 0;
          job.currentStep = `正在解析分支 ${msg.branch.name} (${msg.idx + 1}/${msg.totalBranches}) 的符号与调用关系...`;
          this.emitProgress(job);
        } else if (msg.type === "progress") {
          const basePercent = 25 + Math.floor((msg.idx / Math.max(msg.totalBranches, 1)) * 70);
          const branchSpan = Math.floor(70 / Math.max(msg.totalBranches, 1));
          job.processedFiles = msg.processed;
          job.totalFiles = msg.total;
          job.percent = Math.min(
            95,
            basePercent + Math.floor((msg.processed / Math.max(msg.total, 1)) * branchSpan)
          );
          job.currentStep = `解析分支 ${msg.branch.name}: ${msg.processed}/${msg.total} 文件`;
          this.emitProgress(job);
        } else if (msg.type === "branch_done") {
          job.completedBranches = msg.idx + 1;
          job.percent = Math.min(
            95,
            25 + Math.floor(((msg.idx + 1) / Math.max(msg.totalBranches, 1)) * 70)
          );
          if (msg.skipped) {
            job.skippedBranches = (job.skippedBranches ?? 0) + 1;
            this.logStep(
              job,
              `分支 ${msg.branch.name}@${msg.branch.sha} 无变更，增量跳过 (${msg.summary.symbolCount} 符号 / ${msg.summary.callEdgeCount} 调用边)`
            );
          } else {
            job.updatedBranches = (job.updatedBranches ?? 0) + 1;
            this.logStep(
              job,
              `分支 ${msg.branch.name}@${msg.branch.sha} 刷新完成: ${msg.summary.fileCount} 文件, ${msg.summary.symbolCount} 符号, ${msg.summary.callEdgeCount} 调用边`
            );
          }
        } else if (msg.type === "done") {
          finish();
        } else if (msg.type === "error") {
          finish(new Error(msg.message));
        }
      });

      worker.on("error", (err) => {
        finish(err instanceof Error ? err : new Error(String(err)));
      });

      worker.on("exit", (code) => {
        if (!settled) {
          finish(code === 0 ? undefined : new Error(`Refresh worker exited with code ${code}`));
        }
      });
    });
  }

  /**
   * Starts (or awaits) a multi-branch refresh pipeline for a single repository:
   * 1. Git multi-branch fetch/sync (if remoteUrl is configured)
   * 2. Resolve tracked branches asynchronously (zero sync git forks)
   * 3. Incrementally build/refresh per-branch code knowledge & call graph in a Worker thread
   */
  async refreshRepo(
    repoId: string,
    options: {
      trigger?: RefreshJobProgress["trigger"];
      force?: boolean;
    } = {}
  ): Promise<RefreshJobProgress> {
    const existing = this.activeJobs.get(repoId);
    if (existing) {
      return existing;
    }

    const repo = this.registry.getConfig(repoId);
    if (!repo) {
      throw new Error(`Repository not found: ${repoId}`);
    }

    const job: RefreshJobProgress = {
      jobId: crypto.randomUUID().slice(0, 8),
      repoId,
      trigger: options.trigger ?? "manual",
      force: Boolean(options.force),
      state: "queued",
      currentStep: "等待开始刷新...",
      completedBranches: 0,
      totalBranches: 0,
      updatedBranches: 0,
      skippedBranches: 0,
      noChanges: false,
      processedFiles: 0,
      totalFiles: 0,
      percent: 0,
      startedAt: new Date().toISOString(),
      logs: [],
    };

    this.activeJobs.set(repoId, job);
    this.pushRecentJob(job);
    this.logStep(job, `开始刷新任务 [${job.trigger}${job.force ? ", force" : ""}]`);

    try {
      // Step 1: Sync remote git repo if remoteUrl is provided
      job.state = "syncing_git";
      job.currentStep = "正在同步 Git 多分支代码...";
      job.percent = 10;
      this.emitProgress(job);

      if (repo.provider !== "local" && repo.remoteUrl) {
        const effectiveConfig: AppConfig = {
          ...this.config,
          gitFetchDepth: this.gitFetchDepth,
        };
        const syncRes = await syncRepository(repo, this.registry, effectiveConfig, this.gitCredentialsStore);
        if (syncRes.status === "error") {
          throw new Error(`Git sync failed: ${syncRes.message ?? "unknown error"}`);
        }
        this.logStep(job, `Git 同步完成 (${syncRes.status})`);

        // Persist auto-detected defaultBranch and/or true remote visibility if changed
        const detectedVis = await fetchRemoteRepoVisibility(repo, this.config, fetch, this.gitCredentialsStore);
        const detectedBranch = syncRes.detectedDefaultBranch;
        const needBranchUpdate = Boolean(detectedBranch && !repo.defaultBranch);
        const needVisUpdate = Boolean(detectedVis && detectedVis !== repo.visibility);
        if (needBranchUpdate || needVisUpdate) {
          const updatedConfigs = this.registry.getAllConfigs().map((r) => {
            if (r.id !== repo.id) return r;
            const nextDefault = needBranchUpdate && detectedBranch ? detectedBranch : r.defaultBranch;
            const nextTracked =
              needBranchUpdate && detectedBranch && (!r.trackedBranches || r.trackedBranches.length === 0)
                ? [detectedBranch]
                : r.trackedBranches;
            return {
              ...r,
              defaultBranch: nextDefault,
              trackedBranches: nextTracked,
              visibility: needVisUpdate && detectedVis ? detectedVis : r.visibility,
            };
          });
          writeReposConfigAtomic(this.config.reposConfigPath, updatedConfigs);
          this.registry.reload(updatedConfigs);
          if (needBranchUpdate) this.logStep(job, `已自动识别默认分支: ${detectedBranch}`);
          if (needVisUpdate) this.logStep(job, `已自动同步远端可见性: ${detectedVis}`);
        }
      } else {
        this.logStep(job, "本地目录仓库，跳过远端 Git 同步");
      }

      // Invalidate cached HEAD/branch snapshot before querying fresh Git refs
      this.registry.invalidateCache(repoId);
      const meta = await this.registry.getMetadataAsync(repoId);
      if (!meta || !meta.exists) {
        throw new Error(`Repository directory does not exist: ${meta?.absPath ?? repoId}`);
      }

      // Step 2: Discover tracked branches asynchronously
      const branches = await resolveTrackedBranchesAsync(
        meta.absPath,
        meta.defaultBranch ?? "main",
        meta.trackedBranches
      );
      job.state = "indexing_branches";
      job.totalBranches = branches.length;
      job.percent = 25;
      job.currentStep = `发现 ${branches.length} 个追踪分支，准备解析代码知识与调用关系...`;
      this.logStep(job, `追踪分支 (${branches.length}): ${branches.map((b) => `${b.name}@${b.sha}`).join(", ")}`);

      // Step 3: Build/update call graph per tracked branch (in Worker thread when compiled)
      const workerScript = this.resolveWorkerScript();
      if (workerScript && branches.length > 0) {
        this.logStep(job, "已调度至独立 Worker 线程执行（不阻塞主事件循环）");
        await this.runBranchesInWorker(workerScript, job, repoId, meta.absPath, branches);
      } else {
        for (let idx = 0; idx < branches.length; idx++) {
          const br = branches[idx];
          job.currentBranch = br.name;
          job.processedFiles = 0;
          job.totalFiles = 0;
          job.currentStep = `正在解析分支 ${br.name} (${idx + 1}/${branches.length}) 的符号与调用关系...`;
          this.emitProgress(job);

          const basePercent = 25 + Math.floor((idx / Math.max(branches.length, 1)) * 70);
          const branchSpan = Math.floor(70 / Math.max(branches.length, 1));

          const res = await this.callGraphStore.indexBranchAsync(repoId, meta.absPath, br, {
            force: job.force,
            onProgress: (processed, total) => {
              job.processedFiles = processed;
              job.totalFiles = total;
              job.percent = Math.min(
                95,
                basePercent + Math.floor((processed / Math.max(total, 1)) * branchSpan)
              );
              job.currentStep = `解析分支 ${br.name}: ${processed}/${total} 文件`;
              this.emitProgress(job);
            },
          });

          job.completedBranches = idx + 1;
          job.percent = Math.min(95, 25 + Math.floor(((idx + 1) / Math.max(branches.length, 1)) * 70));
          if (res.skipped) {
            job.skippedBranches = (job.skippedBranches ?? 0) + 1;
            this.logStep(job, `分支 ${br.name}@${br.sha} 无变更，增量跳过 (${res.summary.symbolCount} 符号 / ${res.summary.callEdgeCount} 调用边)`);
          } else {
            job.updatedBranches = (job.updatedBranches ?? 0) + 1;
            this.logStep(
              job,
              `分支 ${br.name}@${br.sha} 刷新完成: ${res.summary.fileCount} 文件, ${res.summary.symbolCount} 符号, ${res.summary.callEdgeCount} 调用边`
            );
          }
        }
      }

      // Prune orphaned snapshots for branches that were unchecked or deleted remotely
      const prunedBranches = this.callGraphStore.pruneUntrackedBranches(
        repoId,
        branches.map((b) => b.name)
      );
      if (prunedBranches.length > 0) {
        this.logStep(job, `已自动清理废弃/取消追踪分支旧快照: ${prunedBranches.join(", ")}`);
      }

      this.registry.invalidateCache(repoId);
      if ((job.updatedBranches ?? 0) > 0) {
        this.contentCache?.deleteByPrefix(`file:${repoId}:local:`);
        this.contentCache?.deleteByPrefix(`tree:${repoId}:local:`);
        this.contentCache?.deleteByPrefix(`sym:${repoId}:local:`);
      }

      job.state = "completed";
      job.currentBranch = undefined;
      job.percent = 100;
      job.noChanges = branches.length > 0 && (job.updatedBranches ?? 0) === 0;
      job.currentStep = job.noChanges
        ? `全部 ${branches.length} 个分支均无变更，已跳过重建`
        : `全部 ${branches.length} 个分支刷新完成（更新 ${job.updatedBranches ?? 0}，跳过 ${job.skippedBranches ?? 0}）`;
      job.finishedAt = new Date().toISOString();
      this.logStep(job, job.noChanges ? "无代码变更，增量跳过完成" : "刷新任务完成");
    } catch (err) {
      job.state = "failed";
      job.error = err instanceof Error ? err.message : String(err);
      job.currentStep = `刷新失败: ${job.error}`;
      job.finishedAt = new Date().toISOString();
      this.logStep(job, `错误: ${job.error}`);
    } finally {
      this.activeJobs.delete(repoId);
      this.lastJobByRepo.set(repoId, { ...job, logs: [...job.logs] });
      this.emit("job_finished", { ...job, logs: [...job.logs] });
    }

    return job;
  }

  async refreshAll(
    options: { trigger?: RefreshJobProgress["trigger"]; force?: boolean; concurrency?: number } = {}
  ): Promise<RefreshJobProgress[]> {
    const enabledRepos = this.registry
      .getAllConfigs()
      .filter((r) => r.enabled !== false);
    const results: RefreshJobProgress[] = [];
    let cursor = 0;
    const concurrency = Math.max(1, Math.min(options.concurrency ?? 3, enabledRepos.length || 1));

    const worker = async () => {
      while (cursor < enabledRepos.length) {
        const repo = enabledRepos[cursor++];
        results.push(
          await this.refreshRepo(repo.id, {
            trigger: options.trigger ?? "manual",
            force: options.force,
          })
        );
      }
    };

    await Promise.all(Array.from({ length: concurrency }, worker));
    return results;
  }

  private logStep(job: RefreshJobProgress, message: string): void {
    const line = `[${new Date().toISOString().slice(11, 19)}] ${message}`;
    job.logs.push(line);
    if (job.logs.length > 50) job.logs.shift();
    this.emitProgress(job);
  }

  private emitProgress(job: RefreshJobProgress): void {
    this.emit("progress", { ...job, logs: [...job.logs] });
  }

  private pushRecentJob(job: RefreshJobProgress): void {
    // Keep only the latest refresh record per repository (overwrite in-place, move to top)
    const existingIdx = this.recentJobs.findIndex((j) => j.repoId === job.repoId);
    if (existingIdx >= 0) {
      this.recentJobs.splice(existingIdx, 1);
    }
    this.recentJobs.unshift(job);
    if (this.recentJobs.length > 50) {
      this.recentJobs.pop();
    }
  }
}
