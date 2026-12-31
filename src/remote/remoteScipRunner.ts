import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import path from "node:path";
import type { BuildDepsStore } from "../code/buildDepsStore.js";
import { pickBestDepsDotCandidate } from "../code/cmakeDotParser.js";
import type { ScipIndexStore } from "../code/scipStore.js";
import type { GitCredentialsStore } from "../storage/gitCredentialsStore.js";
import type { PlatformsStore } from "../storage/platformsStore.js";
import type {
  RemoteBuildNode,
  RemoteFullBuildModuleResult,
  RemoteScipJob,
  RepoConfig,
} from "../types.js";
import {
  deployBinaryToRemoteSession,
  listLocalScipBinariesInDir,
  resolveDefaultToolsBinDir,
  type DeployScipBinaryResult,
  type LocalScipBinaryInfo,
} from "./binaryDeployer.js";
import {
  convertCompileCommandsAsync,
  parseDriverIncludesOutput,
  parseDriverMacrosOutput,
  type DriverProbeResult,
  type RawCompdbEntry,
} from "./compdbRewriter.js";
import type { RemoteNodesStore } from "./remoteNodesStore.js";
import {
  parseFindCompdbLines,
  parseScipDiagnostics,
  pickBestCompdbCandidate,
  type CompdbCandidateFile,
  type ScipDiagnosticsSummary,
} from "./scipDiagnostics.js";
import {
  shellQuote,
  Ssh2Transport,
  type RemoteExecResult,
  type RemoteSshSession,
  type RemoteSshTransport,
} from "./sshTransport.js";

export {
  parseScipDiagnostics,
  pickBestCompdbCandidate,
  shellQuote,
  Ssh2Transport,
  type CompdbCandidateFile,
  type DeployScipBinaryResult,
  type LocalScipBinaryInfo,
  type RemoteExecResult,
  type RemoteSshSession,
  type RemoteSshTransport,
  type ScipDiagnosticsSummary,
};

function formatLocalDateTime(now: Date): { ymd: string; hm: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return { ymd, hm };
}

export interface NodeProbeResult {
  ok: boolean;
  os?: string;
  glibc?: string;
  resolvedWorkDir?: string;
  workDirWritable?: boolean;
  scipClangFound: boolean;
  scipClangPath: string;
  sysrootFound?: boolean;
  error?: string;
}

function resolveRemotePosixPath(baseDir: string, relOrAbs: string): string {
  const clean = relOrAbs.trim();
  if (!clean) return baseDir.replace(/\/+$/, "") || "/";
  if (clean.startsWith("/")) return path.posix.normalize(clean);
  return path.posix.normalize(path.posix.join(baseDir, clean));
}

const GIT_CRED_HELPER_PARAM =
  `'credential.helper=' 'credential.helper=!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "$_MCP_GIT_USER" "$_MCP_GIT_PASS"; }; f'`;

function buildShellCmdInDir(
  workDir: string,
  command: string,
  envSetupCmd?: string,
  gitCred?: { username: string; token: string },
  platform?: { alias: string; name: string }
): string {
  const exports: string[] = ["GIT_TERMINAL_PROMPT=0"];
  if (gitCred?.token) {
    const user = gitCred.username || "oauth2";
    exports.push(
      `_MCP_GIT_USER=${shellQuote(user)}`,
      `_MCP_GIT_PASS=${shellQuote(gitCred.token)}`,
      `GIT_CONFIG_PARAMETERS=${shellQuote(GIT_CRED_HELPER_PARAM)}`
    );
  }
  if (platform?.alias) {
    exports.push(
      `PLATFORM_ALIAS=${shellQuote(platform.alias)}`,
      `PLATFORM_NAME=${shellQuote(platform.name || platform.alias)}`
    );
  }
  const parts: string[] = [`export ${exports.join(" ")}`, `cd ${shellQuote(workDir)}`];
  if (envSetupCmd && envSetupCmd.trim()) {
    parts.push(envSetupCmd.trim());
  }
  parts.push(command.trim());
  return parts.join(" && ");
}

/**
 * Orchestrates remote SSH/SFTP SCIP L2 indexing jobs on configured Linux build machines
 * (e.g. QNX / Android / T-Box build servers), streams real-time progress via EventEmitter/SSE,
 * supports daily scheduled auto-triggers, failure diagnostics parsing, one-click SFTP binary deploy,
 * pulls the resulting `.scip` artifact back over SFTP, and imports directly into SQLite WAL `ScipIndexStore`.
 */
export interface ScipImportedEvent {
  repoId: string;
  branch: string;
  variant: string;
  commitSha: string;
}

export interface RemoteGitCredentials {
  gitlabDeployToken?: string;
  gitlabDeployUser?: string;
}

const REMOTE_QUICK_CMD_TIMEOUT_MS = 60_000;
const REMOTE_MODULE_BUILD_TIMEOUT_MS = 60 * 60_000; // 60 min
const REMOTE_FULL_BUILD_TIMEOUT_MS = 180 * 60_000; // 3 hours
const REMOTE_SCIP_INDEX_TIMEOUT_MS = 60 * 60_000; // 60 min

export class RemoteScipRunner extends EventEmitter {
  private readonly store: RemoteNodesStore;
  private readonly scipStore: ScipIndexStore;
  private readonly buildDepsStore?: BuildDepsStore;
  private readonly transport: RemoteSshTransport;
  private readonly onScipImported?: (event: ScipImportedEvent) => void;
  private readonly getRepoConfig?: (repoId: string) => RepoConfig | undefined;
  private readonly gitCredentials?: RemoteGitCredentials;
  private readonly gitCredentialsStore?: GitCredentialsStore;
  private readonly platformsStore?: PlatformsStore;
  private readonly toolsBinDir: string;
  private readonly activeByTarget = new Map<string, RemoteScipJob>();
  private readonly activeHandlesByJobId = new Map<
    string,
    { job: RemoteScipJob; session?: RemoteSshSession; cancelled: boolean }
  >();
  private readonly recentJobs: RemoteScipJob[] = [];
  private scheduleTimer?: NodeJS.Timeout;

  constructor(
    store: RemoteNodesStore,
    scipStore: ScipIndexStore,
    options: {
      transport?: RemoteSshTransport;
      buildDepsStore?: BuildDepsStore;
      onScipImported?: (event: ScipImportedEvent) => void;
      getRepoConfig?: (repoId: string) => RepoConfig | undefined;
      gitCredentials?: RemoteGitCredentials;
      gitCredentialsStore?: GitCredentialsStore;
      platformsStore?: PlatformsStore;
      toolsBinDir?: string;
    } = {}
  ) {
    super();
    this.store = store;
    this.scipStore = scipStore;
    this.buildDepsStore = options.buildDepsStore;
    this.transport = options.transport ?? new Ssh2Transport();
    this.onScipImported = options.onScipImported;
    this.getRepoConfig = options.getRepoConfig;
    this.gitCredentials = options.gitCredentials;
    this.gitCredentialsStore = options.gitCredentialsStore;
    this.platformsStore = options.platformsStore;
    this.toolsBinDir = path.resolve(options.toolsBinDir ?? resolveDefaultToolsBinDir());
  }

  private resolvePlatformEnv(variant: string): { alias: string; name: string } | undefined {
    const clean = (variant || "").trim();
    if (!clean) return undefined;
    const found = this.platformsStore?.getByAlias(clean);
    return found ? { alias: found.alias, name: found.name } : { alias: clean, name: clean };
  }

  /**
   * Starts lightweight 30-second scheduler checking daily HH:MM bindings (unref'd timer).
   */
  startScheduler(checkIntervalMs = 30_000): void {
    this.stop();
    const interval = Math.max(5_000, checkIntervalMs);
    this.scheduleTimer = setInterval(() => {
      try {
        this.runDueScheduledJobs(new Date());
      } catch {
        // never crash timer loop
      }
    }, interval);
    this.scheduleTimer.unref();
  }

  stop(): void {
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = undefined;
    }
  }

  /**
   * Checks all single-module bindings AND full-source build groups with `scheduleTime` matching `now`'s
   * local HH:MM that haven't run today, marks today's date, and kicks off their remote jobs.
   */
  runDueScheduledJobs(now: Date = new Date()): string[] {
    const { ymd, hm } = formatLocalDateTime(now);
    const triggered: string[] = [];
    for (const binding of this.store.listBindings()) {
      if (!binding.scheduleTime || binding.scheduleTime !== hm) continue;
      if (binding.lastScheduledDate === ymd) continue;
      this.store.markBindingScheduledRun(binding.id, ymd);
      triggered.push(binding.id);
      void this.triggerBindingJob(binding.id, { trigger: "scheduled" }).catch(() => {
        // job state & error are recorded in recentJobs
      });
    }
    for (const group of this.store.listFullBuilds()) {
      if (!group.scheduleTime || group.scheduleTime !== hm) continue;
      if (group.lastScheduledDate === ymd) continue;
      this.store.markFullBuildScheduledRun(group.id, ymd);
      triggered.push(`full:${group.id}`);
      void this.triggerFullBuildGroup(group.id, { trigger: "scheduled" }).catch(() => {
        // job state & error are recorded in recentJobs
      });
    }
    return triggered;
  }

  listLocalScipBinaries(): LocalScipBinaryInfo[] {
    return listLocalScipBinariesInDir(this.toolsBinDir);
  }

  private async deployBinaryOverSession(
    session: RemoteSshSession,
    node: RemoteBuildNode,
    binaryName: string,
    remoteTargetPath?: string,
    onLog?: (msg: string) => void
  ): Promise<DeployScipBinaryResult> {
    const workDir = await this.resolveRemoteWorkDir(session, node.workDir, false);
    return deployBinaryToRemoteSession({
      session,
      node,
      toolsBinDir: this.toolsBinDir,
      workDir,
      binaryName,
      remoteTargetPath,
      onLog,
      onResolvedPath: (resolvedPath) => this.store.updateNodeScipClangPath(node.id, resolvedPath),
    });
  }

  /**
   * Streams a local scip-clang bundle or binary from `tools/bin/<binaryName>` to a remote Linux build node over SFTP.
   */
  async deployScipClangBinary(
    nodeId: string,
    binaryName: string,
    remoteTargetPath?: string
  ): Promise<DeployScipBinaryResult> {
    const node = this.store.getNodeInternal(nodeId);
    if (!node) {
      throw new Error(`远端编译机不存在: ${nodeId}`);
    }

    const cleanName = binaryName.trim();
    if (
      !cleanName ||
      cleanName.includes("/") ||
      cleanName.includes("\\") ||
      cleanName.includes("..") ||
      cleanName.includes("\0") ||
      path.basename(cleanName) !== cleanName
    ) {
      throw new Error("非法的二进制文件名（不允许包含路径分隔符或 ..）");
    }

    const creds = this.store.decryptNodeCredentials(node);
    let session: RemoteSshSession | undefined;
    try {
      session = await this.transport.connect(node, creds);
      return await this.deployBinaryOverSession(session, node, cleanName, remoteTargetPath);
    } catch (err) {
      return {
        ok: false,
        nodeId: node.id,
        binaryName: binaryName.trim(),
        remotePath: remoteTargetPath?.trim() || node.scipClangPath || "",
        sizeBytes: 0,
        executableOk: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      session?.close();
    }
  }

  getJobs(limit = 30): RemoteScipJob[] {
    const active = [...this.activeByTarget.values()];
    const activeIds = new Set(active.map((j) => j.jobId));
    const finished = this.recentJobs.filter((j) => !activeIds.has(j.jobId));
    return [...active, ...finished].slice(0, limit).map((j) => ({ ...j, logs: [...j.logs] }));
  }

  getJob(jobId: string): RemoteScipJob | undefined {
    for (const j of this.activeByTarget.values()) {
      if (j.jobId === jobId) return { ...j, logs: [...j.logs] };
    }
    const found = this.recentJobs.find((j) => j.jobId === jobId);
    return found ? { ...found, logs: [...found.logs] } : undefined;
  }

  /**
   * Cancels an active remote SCIP build/index job by closing its SSH session cleanly.
   */
  cancelJob(jobId: string): boolean {
    const handle = this.activeHandlesByJobId.get(jobId);
    if (!handle) return false;
    handle.cancelled = true;
    handle.job.currentStep = "正在中止远程任务...";
    handle.job.logs.push(`[${new Date().toTimeString().slice(0, 8)}] 管理员手动中止任务`);
    this.emitProgress(handle.job);
    try {
      handle.session?.close();
    } catch {
      // ignore close errors
    }
    return true;
  }

  async testNodeConnection(nodeId: string): Promise<NodeProbeResult> {
    const node = this.store.getNodeInternal(nodeId);
    if (!node) {
      throw new Error(`远端编译机不存在: ${nodeId}`);
    }
    const creds = this.store.decryptNodeCredentials(node);
    const scipBin = (node.scipClangPath || "").trim();

    let session: RemoteSshSession | undefined;
    try {
      session = await this.transport.connect(node, creds);
      const resolvedWorkDir = await this.resolveRemoteWorkDir(session, node.workDir, false);
      const scipCheckCmd = scipBin
        ? `if [ -x ${shellQuote(scipBin)} ] || command -v ${shellQuote(scipBin)} >/dev/null 2>&1; then echo "SCIP:OK"; else echo "SCIP:MISSING"; fi`
        : `echo "SCIP:AUTO"`;
      const workDirCheckCmd = `if mkdir -p ${shellQuote(`${resolvedWorkDir}/modules`)} ${shellQuote(`${resolvedWorkDir}/full`)} ${shellQuote(`${resolvedWorkDir}/tools`)} ${shellQuote(`${resolvedWorkDir}/tmp`)} 2>/dev/null && [ -w ${shellQuote(resolvedWorkDir)} ]; then echo "WORKDIR:OK"; else echo "WORKDIR:FAIL"; fi`;
      const probeParts = [
        `echo "OS:$(uname -srm 2>/dev/null || echo unknown)"`,
        `echo "GLIBC:$(ldd --version 2>&1 | head -n 1 || echo unknown)"`,
        workDirCheckCmd,
        scipCheckCmd,
      ];
      if (node.defaultSysroot) {
        probeParts.push(
          `if [ -d ${shellQuote(node.defaultSysroot)} ]; then echo "SYSROOT:OK"; else echo "SYSROOT:MISSING"; fi`
        );
      }

      const res = await session.exec(probeParts.join(" ; "));
      const out = res.stdout;
      const pick = (prefix: string) => {
        const line = out.split(/\r?\n/).find((l) => l.startsWith(prefix));
        return line ? line.slice(prefix.length).trim() : undefined;
      };
      const scipStatus = pick("SCIP:");
      const sysStatus = pick("SYSROOT:");
      const workDirStatus = pick("WORKDIR:");
      return {
        ok: true,
        os: pick("OS:"),
        glibc: pick("GLIBC:"),
        resolvedWorkDir,
        workDirWritable: workDirStatus ? workDirStatus === "OK" : true,
        scipClangFound: scipStatus === "OK",
        scipClangPath: scipBin,
        sysrootFound: node.defaultSysroot ? sysStatus === "OK" : undefined,
      };
    } catch (err) {
      return {
        ok: false,
        scipClangFound: false,
        scipClangPath: scipBin,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      session?.close();
    }
  }

  /**
   * Resolves a node's configured workspace directory (expanding leading `~` via remote `$HOME`)
   * and optionally initializes its standard layout:
   *   `<workDir>/modules/`  - module independent builds
   *   `<workDir>/full/`     - full-source build groups
   *   `<workDir>/tools/`    - auto-deployed scip-clang bundles
   *   `<workDir>/tmp/`      - temporary rewritten compdb & .scip outputs
   */
  private async resolveRemoteWorkDir(
    session: RemoteSshSession,
    configuredWorkDir?: string,
    ensureLayout = true
  ): Promise<string> {
    let raw = (configuredWorkDir || "~/code-mcp-workspace").trim().replace(/\/+$/, "");
    if (!raw) raw = "~/code-mcp-workspace";
    if (raw === "~" || raw.startsWith("~/")) {
      let home = "";
      try {
        const res = await session.exec(`printf '%s' "$HOME"`);
        home = res.stdout.trim().split(/\r?\n/)[0]?.trim() || "";
      } catch {
        // fallback below
      }
      if (home && home.startsWith("/")) {
        raw = raw === "~" ? home : `${home.replace(/\/+$/, "")}/${raw.slice(2)}`;
      } else {
        raw = "/tmp/code-mcp-workspace";
      }
    }
    const resolved = path.posix.normalize(raw).replace(/\/+$/, "") || "/tmp/code-mcp-workspace";
    if (ensureLayout) {
      const mk = await session.exec(
        `mkdir -p ${shellQuote(`${resolved}/modules`)} ${shellQuote(`${resolved}/full`)} ${shellQuote(`${resolved}/tools`)} ${shellQuote(`${resolved}/tmp`)}`
      );
      if (mk.code !== 0) {
        throw new Error(
          `无法创建远端工作区目录 (${resolved}): ${mk.stderr || mk.stdout || `exit=${mk.code}`}`
        );
      }
    }
    return resolved;
  }

  private buildGitPrefixForCandidate(
    remoteUrl: string,
    candidate?: { username: string; token: string }
  ): string {
    if (!/^https?:\/\//i.test(remoteUrl) || !candidate?.token) {
      return "GIT_TERMINAL_PROMPT=0 git";
    }
    const user = candidate.username || "oauth2";
    const helper = '!f() { test "$1" = get && printf "username=%s\\npassword=%s\\n" "$_MCP_GIT_USER" "$_MCP_GIT_PASS"; }; f';
    return [
      "GIT_TERMINAL_PROMPT=0",
      `_MCP_GIT_USER=${shellQuote(user)}`,
      `_MCP_GIT_PASS=${shellQuote(candidate.token)}`,
      "git -c credential.helper=",
      `-c credential.helper=${shellQuote(helper)}`,
    ].join(" ");
  }

  private resolveBestGitCredForBuild(
    repoId?: string
  ): { username: string; token: string } | undefined {
    const repoCfg = repoId ? this.getRepoConfig?.(repoId) : undefined;
    if (this.gitCredentialsStore) {
      const cands = this.gitCredentialsStore.getCandidatesForRepo({
        repoId,
        provider: "gitlab",
        remoteUrl: repoCfg?.remoteUrl,
        envFallback: this.gitCredentials,
      });
      const hit = cands.find((c) => Boolean(c.token));
      if (hit) return { username: hit.username || "oauth2", token: hit.token };
    }
    if (this.gitCredentials?.gitlabDeployToken) {
      return {
        username: this.gitCredentials.gitlabDeployUser || "oauth2",
        token: this.gitCredentials.gitlabDeployToken,
      };
    }
    return undefined;
  }

  /**
   * Ensures `<workDir>/modules/<repoId>` exists and is checked out at the latest `branch`.
   * Automatically clones on first run using the repo's configured remoteUrl if `.git` is absent,
   * automatically trying matching PATs from the Git credential pool (never persisted to `.git/config`).
   * Returns the winning `{ username, token }` so nested `git submodule` calls in build scripts inherit it.
   */
  private async ensureRemoteModuleRepo(
    session: RemoteSshSession,
    moduleDir: string,
    repoId: string,
    branch: string,
    logLine: (msg: string) => void
  ): Promise<{ username: string; token: string } | undefined> {
    const repoCfg = this.getRepoConfig?.(repoId);
    const remoteUrl = repoCfg?.remoteUrl?.trim();
    const isHttp = Boolean(remoteUrl && /^https?:\/\//i.test(remoteUrl));

    const candidates =
      isHttp && this.gitCredentialsStore && repoCfg
        ? this.gitCredentialsStore.getCandidatesForRepo({
            repoId,
            provider: repoCfg.provider,
            remoteUrl,
            envFallback: this.gitCredentials,
          })
        : isHttp && repoCfg
          ? (() => {
              const out: Array<{ id: string; name: string; username: string; token: string; fromPool: boolean }> = [];
              if (this.gitCredentials?.gitlabDeployToken) {
                out.push({
                  id: "__env__",
                  name: ".env",
                  username: this.gitCredentials.gitlabDeployUser || "oauth2",
                  token: this.gitCredentials.gitlabDeployToken,
                  fromPool: false,
                });
              }
              out.push({ id: "__anonymous__", name: "anonymous", username: "", token: "", fromPool: false });
              return out;
            })()
          : [{ id: "__anonymous__", name: "anonymous", username: "", token: "", fromPool: false }];

    const authCandCount = candidates.filter((c) => Boolean(c.token)).length;
    const formatAuthHint = () => {
      if (!isHttp) return "";
      if (authCandCount === 0) {
        return "（当前未配置任何 Git 拉取凭据，请到「系统管理 → 调度与构建策略 → Git 拉取凭据池」添加有该仓库 read_repository 权限的 GitLab PAT，或在 .env 配置 GITLAB_DEPLOY_TOKEN）";
      }
      return `（已自动尝试 ${authCandCount} 组拉取凭据均失败，请确认凭据池中存在具备该仓库 read_repository 权限的有效 PAT）`;
    };

    const gitCheck = await session.exec(
      `if [ -d ${shellQuote(`${moduleDir}/.git`)} ]; then echo GIT_OK; else echo GIT_MISSING; fi`
    );
    const hasGitRepo = !gitCheck.stdout.includes("GIT_MISSING");

    if (!hasGitRepo) {
      if (!remoteUrl) {
        throw new Error(
          `远端工作区目录 ${moduleDir} 尚未初始化 Git 仓库，且本机未配置 ${repoId} 的 Remote URL，无法自动拉取代码`
        );
      }
      logLine(
        `工作区首次拉取模块代码：git clone (${branch}) -> ${moduleDir}` +
          (authCandCount > 0 ? `（可用凭据 ${authCandCount} 组）` : "（无凭据，尝试免密拉取）")
      );
      const parentDir = path.posix.dirname(moduleDir);
      let lastErr = "";
      for (const cand of candidates) {
        const gitBin = this.buildGitPrefixForCandidate(remoteUrl, cand);
        const cloneCmd = [
          `mkdir -p ${shellQuote(parentDir)}`,
          `rm -rf ${shellQuote(moduleDir)}`,
          `${gitBin} clone --branch ${shellQuote(branch)} --single-branch ${shellQuote(remoteUrl)} ${shellQuote(moduleDir)}`,
        ].join(" && ");
        const cloneRes = await session.exec(cloneCmd, (line) => logLine(`[git] ${line}`));
        if (cloneRes.code === 0) {
          if (cand.fromPool) this.gitCredentialsStore?.recordRepoMatch(repoId, cand.id);
          logLine(`远端模块仓库初次克隆完成${cand.token ? `（凭据：${cand.name}）` : ""}`);
          return cand.token ? { username: cand.username || "oauth2", token: cand.token } : undefined;
        }
        lastErr = (cloneRes.stderr || cloneRes.stdout).slice(-400);
      }
      throw new Error(`远端自动 clone 仓库失败：${lastErr}${formatAuthHint()}`);
    }

    let lastErr = "";
    for (const cand of candidates) {
      const gitBin = remoteUrl ? this.buildGitPrefixForCandidate(remoteUrl, cand) : "GIT_TERMINAL_PROMPT=0 git";
      const pullCmd = [
        `${gitBin} -C ${shellQuote(moduleDir)} fetch --prune origin ${shellQuote(branch)}`,
        `${gitBin} -C ${shellQuote(moduleDir)} checkout -B ${shellQuote(branch)} FETCH_HEAD`,
      ].join(" && ");
      const pullRes = await session.exec(pullCmd, (line) => logLine(`[git] ${line}`));
      if (pullRes.code === 0) {
        if (cand.fromPool) this.gitCredentialsStore?.recordRepoMatch(repoId, cand.id);
        logLine(`远端代码已更新至最新提交${cand.token ? `（凭据：${cand.name}）` : ""}`);
        return cand.token ? { username: cand.username || "oauth2", token: cand.token } : undefined;
      }
      lastErr = (pullRes.stderr || pullRes.stdout).slice(-400);
    }
    throw new Error(`远端代码拉取失败：${lastErr}${formatAuthHint()}`);
  }

  /**
   * Lists `compile_commands.json` files with mtime under `searchRoot` (up to `maxDepth`).
   */
  private async listRemoteCompdbCandidates(
    session: RemoteSshSession,
    searchRoot: string,
    maxDepth = 5
  ): Promise<CompdbCandidateFile[]> {
    const cmd = [
      `OUT=$(find ${shellQuote(searchRoot)} -maxdepth ${maxDepth} -name 'compile_commands.json' -type f -printf '%T@ %p\\n' 2>/dev/null | sort -rn | head -n 80)`,
      `if [ -z "$OUT" ]; then OUT=$(find ${shellQuote(searchRoot)} -maxdepth ${maxDepth} -name 'compile_commands.json' -type f 2>/dev/null | head -n 80); fi`,
      `printf '%s' "$OUT"`,
    ].join(" ; ");
    const res = await session.exec(cmd);
    return parseFindCompdbLines(res.stdout);
  }

  /**
   * Smartly locates the best `compile_commands.json` under `searchRoot`:
   * excludes test/third_party noise and prefers paths matching the target platform/variant & moduleName.
   */
  private async autoFindRemoteCompdb(
    session: RemoteSshSession,
    searchRoot: string,
    maxDepth = 5,
    opts: { variant?: string; moduleName?: string; preferDir?: string } = {}
  ): Promise<string | undefined> {
    const candidates = await this.listRemoteCompdbCandidates(session, searchRoot, maxDepth);
    return pickBestCompdbCandidate(candidates, opts);
  }

  /**
   * Optional CMake `deps.dot` collector:
   * 1. Looks for an existing master `deps.dot` / `graphviz.dot` inside `buildDir` or `searchRoot`
   *    (rejecting per-target split files like `deps.dot.<target>` and test/third_party noise).
   * 2. If none exists and `<buildDir>/CMakeCache.txt` + `cmake` exist, runs a fast no-compile
   *    `cmake --graphviz=<tmp>.deps.dot <buildDir>` to generate it cleanly and cleans up temp files.
   * Never throws or fails the SCIP job for non-CMake projects.
   */
  private async collectAndImportCmakeDeps(
    session: RemoteSshSession,
    opts: {
      repoId: string;
      branch: string;
      variant: string;
      commitSha: string;
      workDir: string;
      tag: string;
      buildDir: string;
      searchRoot: string;
      sharedDotCache?: Map<string, { dotText: string; sourcePath: string } | null>;
    },
    logLine: (msg: string) => void
  ): Promise<void> {
    if (!this.buildDepsStore) return;
    try {
      const moduleShort = opts.repoId.split("/").pop() || opts.repoId;
      const cacheKey = opts.buildDir;
      const cached = opts.sharedDotCache?.get(cacheKey);
      if (cached !== undefined) {
        if (cached) {
          const imported = this.buildDepsStore.importDotText(
            opts.repoId,
            cached.dotText,
            opts.commitSha,
            opts.branch,
            opts.variant,
            cached.sourcePath
          );
          logLine(
            `CMake 构建目标依赖入库完成：${imported.targetCount} 目标 / ${imported.edgeCount} 依赖边 (${opts.variant})`
          );
        }
        return;
      }

      const findCmd = `find ${shellQuote(opts.buildDir)} -maxdepth 3 -name '*.dot' -type f -printf '%T@ %p\\n' 2>/dev/null || find ${shellQuote(opts.buildDir)} -maxdepth 3 -name '*.dot' -type f 2>/dev/null | head -n 40`;
      const findRes = await session.exec(findCmd, undefined, { timeoutMs: 20_000 });
      let dotPath = pickBestDepsDotCandidate(parseFindCompdbLines(findRes.stdout), {
        variant: opts.variant,
        moduleName: moduleShort,
        preferDir: opts.buildDir,
      });

      if (!dotPath && opts.searchRoot !== opts.buildDir) {
        const findRootCmd = `find ${shellQuote(opts.searchRoot)} -maxdepth 3 -name '*.dot' -type f -printf '%T@ %p\\n' 2>/dev/null || find ${shellQuote(opts.searchRoot)} -maxdepth 3 -name '*.dot' -type f 2>/dev/null | head -n 40`;
        const findRootRes = await session.exec(findRootCmd, undefined, { timeoutMs: 20_000 });
        dotPath = pickBestDepsDotCandidate(parseFindCompdbLines(findRootRes.stdout), {
          variant: opts.variant,
          moduleName: moduleShort,
          preferDir: opts.buildDir,
        });
      }

      let generatedTmpDir = "";
      let sourcePath = dotPath || "";

      if (!dotPath) {
        const checkCmake = await session.exec(
          `if [ -f ${shellQuote(`${opts.buildDir}/CMakeCache.txt`)} ] && command -v cmake >/dev/null 2>&1; then echo CMAKE_OK; else echo NO_CMAKE; fi`,
          undefined,
          { timeoutMs: 15_000 }
        );
        if (checkCmake.stdout.includes("CMAKE_OK")) {
          generatedTmpDir = `${opts.workDir}/tmp/${opts.tag}-dot`;
          const generatedDotFile = `${generatedTmpDir}/deps.dot`;
          const genRes = await session.exec(
            `mkdir -p ${shellQuote(generatedTmpDir)} && cmake --graphviz=${shellQuote(generatedDotFile)} ${shellQuote(opts.buildDir)} >/dev/null 2>&1 && if [ -s ${shellQuote(generatedDotFile)} ]; then echo DOT_OK; fi`,
            undefined,
            { timeoutMs: 90_000 }
          );
          if (genRes.stdout.includes("DOT_OK")) {
            dotPath = generatedDotFile;
            sourcePath = `${opts.buildDir}/CMakeCache.txt (auto --graphviz)`;
          } else {
            await session
              .exec(`rm -rf ${shellQuote(generatedTmpDir)}`, undefined, { timeoutMs: 15_000 })
              .catch(() => {});
            generatedTmpDir = "";
          }
        }
      }

      if (!dotPath) {
        opts.sharedDotCache?.set(cacheKey, null);
        return;
      }

      let dotBuf: Buffer;
      try {
        dotBuf = await session.downloadBuffer(dotPath);
      } finally {
        if (generatedTmpDir) {
          await session
            .exec(`rm -rf ${shellQuote(generatedTmpDir)}`, undefined, { timeoutMs: 15_000 })
            .catch(() => {});
        }
      }
      const dotText = dotBuf.toString("utf8");
      if (!dotText.trim()) {
        opts.sharedDotCache?.set(cacheKey, null);
        return;
      }

      opts.sharedDotCache?.set(cacheKey, { dotText, sourcePath });
      const imported = this.buildDepsStore.importDotText(
        opts.repoId,
        dotText,
        opts.commitSha,
        opts.branch,
        opts.variant,
        sourcePath
      );
      logLine(
        `CMake 构建目标依赖入库完成：${imported.targetCount} 目标 / ${imported.edgeCount} 依赖边 (${opts.variant})`
      );
    } catch (err) {
      logLine(
        `CMake deps.dot 采集跳过（不影响 SCIP）：${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  /**
   * Automatically locates a module's source directory inside a full-source workspace root.
   */
  private async autoFindRemoteModuleDir(
    session: RemoteSshSession,
    fullRoot: string,
    repoId: string
  ): Promise<string> {
    const shortName = repoId.split("/").pop() || repoId;
    const cand1 = path.posix.join(fullRoot, repoId);
    const cand2 = path.posix.join(fullRoot, shortName);
    const cmd = [
      `if [ -d ${shellQuote(cand1)} ]; then printf '%s' ${shellQuote(cand1)}`,
      `elif [ -d ${shellQuote(cand2)} ]; then printf '%s' ${shellQuote(cand2)}`,
      `else find ${shellQuote(fullRoot)} -maxdepth 4 -type d -name ${shellQuote(shortName)} 2>/dev/null | head -n 1`,
      `fi`,
    ].join(" ; ");
    const res = await session.exec(cmd);
    const found = res.stdout.trim().split(/\r?\n/)[0]?.trim();
    return found && found.startsWith("/") ? found : cand2;
  }

  private async detectRemoteQnxTarget(session: RemoteSshSession): Promise<string | undefined> {
    try {
      const res = await session.exec(`printf '%s' "\${QNX_TARGET:-}"`);
      const val = res.stdout.trim();
      return val && val.startsWith("/") ? val : undefined;
    } catch {
      return undefined;
    }
  }

  private async probeRemoteCompilerDriver(
    session: RemoteSshSession,
    compiler: string,
    isCpp: boolean,
    probeFlags: string[],
    cwd: string
  ): Promise<DriverProbeResult> {
    const lang = isCpp ? "c++" : "c";
    const flagPart = probeFlags.map(shellQuote).join(" ");
    const cdPrefix = cwd ? `cd ${shellQuote(cwd)} 2>/dev/null || true; ` : "";
    const incCmd = `${cdPrefix}${shellQuote(compiler)} ${flagPart} -E -x ${lang} -v /dev/null 2>&1 || true`;
    const macCmd = `${cdPrefix}${shellQuote(compiler)} ${flagPart} -dM -E -x ${lang} /dev/null 2>/dev/null || true`;
    let includes: string[] = [];
    let macros: string[] = [];
    try {
      const incRes = await session.exec(incCmd);
      includes = parseDriverIncludesOutput(incRes.stderr || incRes.stdout);
    } catch {
      // non-fatal
    }
    try {
      const macRes = await session.exec(macCmd);
      macros = parseDriverMacrosOutput(macRes.stdout);
    } catch {
      // non-fatal
    }
    return { includes, macros };
  }

  private async downloadAndConvertCompdb(
    session: RemoteSshSession,
    opts: {
      remoteCompdbPath: string;
      remoteCompdbOut: string;
      projectRoot: string;
      explicitTarget?: string;
      explicitSysroot?: string;
      remoteQnxTarget?: string;
      onlyInProjectRoot?: boolean;
      extraArgs?: string[];
      sampleLimit?: number;
      probeCache?: Map<string, DriverProbeResult>;
      rawCompdbCache?: Map<string, RawCompdbEntry[]>;
    },
    logLine: (msg: string) => void
  ): Promise<{ processedEntries: number; inputEntries: number; summaryLine: string }> {
    let rawEntries = opts.rawCompdbCache?.get(opts.remoteCompdbPath);
    if (!rawEntries) {
      logLine(`正在通过 SFTP 拉取 compile_commands.json: ${opts.remoteCompdbPath}`);
      let rawBuf: Buffer;
      try {
        rawBuf = await session.downloadBuffer(opts.remoteCompdbPath);
      } catch (err) {
        throw new Error(
          `无法读取远端 compile_commands.json (${opts.remoteCompdbPath}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawBuf.toString("utf8"));
      } catch (err) {
        throw new Error(
          `compile_commands.json 解析失败 (${opts.remoteCompdbPath}): ${
            err instanceof Error ? err.message : String(err)
          }`
        );
      }
      if (!Array.isArray(parsed)) {
        throw new Error(`compile_commands.json 格式无效（应为 JSON 数组）: ${opts.remoteCompdbPath}`);
      }
      rawEntries = parsed as RawCompdbEntry[];
      opts.rawCompdbCache?.set(opts.remoteCompdbPath, rawEntries);
    }

    const { converted, stats } = await convertCompileCommandsAsync(rawEntries, {
      explicitTarget: opts.explicitTarget,
      explicitSysroot: opts.explicitSysroot,
      remoteQnxTarget: opts.remoteQnxTarget,
      projectRoot: opts.projectRoot,
      normalizePaths: true,
      onlyInProjectRoot: opts.onlyInProjectRoot,
      extraArgs: opts.extraArgs,
      enableProbe: true,
      probeCache: opts.probeCache,
      probeDriver: (compiler, isCpp, pflags, cwd) =>
        this.probeRemoteCompilerDriver(session, compiler, isCpp, pflags, cwd),
      sampleLimit: opts.sampleLimit,
    });

    if (converted.length === 0) {
      throw new Error(
        `转换后无有效编译条目 (原始 ${stats.inputEntries} 条，已过滤 ${stats.filteredOutCount} 条)，请检查模块路径与 compile_commands.json`
      );
    }

    const summaryLine =
      `处理条数: ${stats.processedEntries}/${stats.inputEntries} | ` +
      `识别交叉编译平台: ${stats.detectedPlatform} (${stats.crossEntriesDetected} 条) | ` +
      `路径归一化: ${stats.normalizedPathCount} 条 | 实测探测驱动: ${stats.probedDrivers}`;
    logLine(`[本机 MCP 转换完成] ${summaryLine}`);

    const outBuf = Buffer.from(JSON.stringify(converted, null, 2), "utf8");
    await session.uploadBuffer(opts.remoteCompdbOut, outBuf);
    logLine(`已回传 Clang 兼容 compdb (${(outBuf.length / 1024).toFixed(1)} KB) -> ${opts.remoteCompdbOut}`);

    return {
      processedEntries: stats.processedEntries,
      inputEntries: stats.inputEntries,
      summaryLine,
    };
  }

  private async ensureRemoteScipBinary(
    session: RemoteSshSession,
    node: RemoteBuildNode,
    job: RemoteScipJob,
    logLine: (msg: string) => void
  ): Promise<string> {
    let effectiveScipBin = (node.scipClangPath || "").trim();
    let needAutoDeploy = !effectiveScipBin || effectiveScipBin === "auto";
    if (!needAutoDeploy) {
      const scipCheck = await session.exec(
        `if [ -x ${shellQuote(effectiveScipBin)} ] || command -v ${shellQuote(effectiveScipBin)} >/dev/null 2>&1; then echo SCIP_READY; else echo SCIP_MISSING; fi`
      );
      if (scipCheck.stdout.includes("SCIP_MISSING")) {
        needAutoDeploy = true;
      }
    }

    if (needAutoDeploy) {
      const localBins = this.listLocalScipBinaries();
      const chosen = localBins[0];
      if (!chosen) {
        throw new Error(
          `远端未检测到 scip-clang (${effectiveScipBin || "未配置"})，且服务端 tools/bin/ 下暂无可自动分发的安装包`
        );
      }
      job.state = "deploying_scip";
      job.percent = Math.max(job.percent, 15);
      job.currentStep = `远端未安装 scip-clang，正在自动经 SFTP 分发内置包 (${chosen.name})...`;
      logLine(job.currentStep);

      const deployRes = await this.deployBinaryOverSession(
        session,
        node,
        chosen.name,
        undefined,
        logLine
      );
      if (!deployRes.ok || !deployRes.executableOk) {
        throw new Error(
          `自动分发 scip-clang 失败：${deployRes.glibcWarning || deployRes.error || deployRes.versionOutput || "远端不可执行"}`
        );
      }
      effectiveScipBin = deployRes.remotePath;
      logLine(`自动分发成功并已记住远端路径：${effectiveScipBin}`);
    }
    return effectiveScipBin || "scip-clang";
  }

  async triggerBindingJob(
    bindingId: string,
    overrides: { sample?: number; skipBuild?: boolean; trigger?: "manual" | "scheduled" } = {}
  ): Promise<RemoteScipJob> {
    const binding = this.store.getBinding(bindingId);
    if (!binding) {
      throw new Error(`SCIP 远程任务绑定不存在: ${bindingId}`);
    }
    const node = this.store.getNodeInternal(binding.nodeId);
    if (!node) {
      throw new Error(`关联的远端编译机不存在: ${binding.nodeId}`);
    }

    const targetKey = `${binding.repoId}\0${binding.branch}\0${binding.variant}`;
    const existing = this.activeByTarget.get(targetKey);
    if (existing) {
      return { ...existing, logs: [...existing.logs] };
    }

    const job: RemoteScipJob = {
      jobId: `scip-${crypto.randomBytes(4).toString("hex")}`,
      kind: "module",
      bindingId: binding.id,
      trigger: overrides.trigger ?? "manual",
      skipBuild: Boolean(overrides.skipBuild),
      repoId: binding.repoId,
      branch: binding.branch,
      variant: binding.variant,
      nodeId: node.id,
      nodeName: node.name,
      state: "queued",
      percent: 5,
      currentStep: `准备连接远端编译机 ${node.name} (${node.host})...`,
      startedAt: new Date().toISOString(),
      logs: [],
    };

    this.activeByTarget.set(targetKey, job);
    const jobHandle: { job: RemoteScipJob; session?: RemoteSshSession; cancelled: boolean } = {
      job,
      cancelled: false,
    };
    this.activeHandlesByJobId.set(job.jobId, jobHandle);
    this.emitProgress(job);

    const rawDiagLines: string[] = [];
    const logLine = (line: string) => {
      const ts = new Date().toTimeString().slice(0, 8);
      job.logs.push(`[${ts}] ${line}`);
      if (job.logs.length > 300) job.logs.shift();
      this.emitProgress(job);
    };

    let session: RemoteSshSession | undefined;
    let remoteCompdbOut = "";
    let remoteScipOut = "";
    let tempCleaned = false;

    try {
      // 1. Connect SSH
      job.state = "connecting";
      job.percent = 12;
      job.currentStep = `正在建立 SSH 连接: ${node.username}@${node.host}:${node.port}`;
      logLine(job.currentStep);

      const creds = this.store.decryptNodeCredentials(node);
      session = await this.transport.connect(node, creds);
      jobHandle.session = session;
      if (jobHandle.cancelled) throw new Error("任务已被管理员中止");
      logLine("SSH 连接成功");

      // 1a. Resolve built-in workspace layout: <workDir>/{modules,full,tools,tmp}
      const workDir = await this.resolveRemoteWorkDir(session, node.workDir, true);
      const projectRoot = binding.remoteProjectRoot.trim()
        ? binding.remoteProjectRoot.trim().replace(/\/+$/, "")
        : `${workDir}/modules/${binding.repoId}`;
      remoteCompdbOut = `${workDir}/tmp/${job.jobId}.clang.json`;
      remoteScipOut = `${workDir}/tmp/${job.jobId}.scip`;
      logLine(`模块工作目录: ${projectRoot}`);

      // 1b. Ensure scip-clang exists on remote node; auto-deploy repo-bundled glibc 2.31 package if missing!
      const effectiveScipBin = await this.ensureRemoteScipBinary(session, node, job, logLine);

      // 1c. Stage 1: Sync/clone module source repository into workspace (skipped when skipBuild=true)
      let matchedGitCred: { username: string; token: string } | undefined;
      if (!overrides.skipBuild && binding.autoGitPull !== false) {
        job.state = "updating_code";
        job.percent = 18;
        job.currentStep = `正在同步远端模块代码 (${binding.branch})...`;
        logLine(job.currentStep);
        matchedGitCred = await this.ensureRemoteModuleRepo(
          session,
          projectRoot,
          binding.repoId,
          binding.branch,
          logLine
        );
      }

      // 1d. Stage 2: Execute remote module build command (custom or inherited from platform default)
      const effectiveModuleBuildCmd =
        binding.remoteBuildCommand?.trim() ||
        this.platformsStore?.getByAlias(binding.variant)?.moduleBuildCommand?.trim() ||
        "";
      if (!overrides.skipBuild && effectiveModuleBuildCmd) {
        job.state = "building";
        job.percent = 24;
        job.currentStep = "正在远端执行模块构建命令（生成 compile_commands.json）...";
        logLine(`${job.currentStep} -> ${effectiveModuleBuildCmd}`);
        const buildCmd = buildShellCmdInDir(
          projectRoot,
          effectiveModuleBuildCmd,
          node.envSetupCmd,
          matchedGitCred ?? this.resolveBestGitCredForBuild(binding.repoId),
          this.resolvePlatformEnv(binding.variant)
        );
        const buildRes = await session.exec(
          buildCmd,
          (line) => {
            logLine(`[build] ${line}`);
          },
          { timeoutMs: REMOTE_MODULE_BUILD_TIMEOUT_MS }
        );
        if (buildRes.code !== 0) {
          throw new Error(
            `远端构建命令失败 (exit=${buildRes.code})：${(buildRes.stderr || buildRes.stdout).slice(-400)}`
          );
        }
        logLine("远端模块构建完成");
      } else if (!overrides.skipBuild) {
        throw new Error("未配置模块构建命令，请在任务或「平台管理」中为该平台设置默认模块构建命令");
      } else {
        logLine("已勾选跳过构建：直接复用远端现有 compile_commands.json 重跑 SCIP");
      }

      // 2. Auto-discover or use configured compile_commands.json, then rewrite locally on MCP server
      job.state = "uploading_script";
      job.percent = 34;
      job.currentStep = "正在定位并由本机 MCP 转换 compile_commands.json...";

      let resolvedCompdbPath = binding.remoteCompdbPath.trim()
        ? resolveRemotePosixPath(projectRoot, binding.remoteCompdbPath)
        : "";
      if (!resolvedCompdbPath) {
        const autoFound = await this.autoFindRemoteCompdb(session, projectRoot, 5, {
          variant: binding.variant,
          preferDir: projectRoot,
        });
        if (!autoFound) {
          throw new Error(
            `未在模块目录 ${projectRoot} 下自动找到 compile_commands.json，请确认构建命令已开启导出（如 -DCMAKE_EXPORT_COMPILE_COMMANDS=ON 或 bear --），或在任务中手动指定路径`
          );
        }
        resolvedCompdbPath = autoFound;
        logLine(`自动发现 compile_commands.json: ${resolvedCompdbPath}`);
      }

      // Best-effort detect remote Git HEAD SHA & QNX_TARGET
      let commitSha = "unknown";
      try {
        const shaRes = await session.exec(
          `git -C ${shellQuote(projectRoot)} rev-parse --short HEAD 2>/dev/null || true`
        );
        const parsedSha = shaRes.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (parsedSha && /^[0-9a-f]{6,40}$/i.test(parsedSha)) {
          commitSha = parsedSha;
        }
      } catch {
        // non-fatal
      }
      job.commitSha = commitSha;
      logLine(`目标仓库 ${binding.repoId}@${binding.branch} [${binding.variant}] HEAD=${commitSha}`);

      const remoteQnxTarget = await this.detectRemoteQnxTarget(session);
      const convResult = await this.downloadAndConvertCompdb(
        session,
        {
          remoteCompdbPath: resolvedCompdbPath,
          remoteCompdbOut,
          projectRoot,
          explicitTarget: binding.targetTriple || node.defaultTarget,
          explicitSysroot: binding.sysroot || node.defaultSysroot,
          remoteQnxTarget,
          extraArgs: binding.extraArgs,
          sampleLimit: overrides.sample ?? binding.sample,
        },
        logLine
      );
      rawDiagLines.push(convResult.summaryLine);

      // 3. Execute pure binary scip-clang directly on remote host (no Node.js required on build machine!)
      job.state = "indexing";
      job.percent = 55;
      job.currentStep = `远端编译机正在运行 scip-clang 生成 ${binding.variant} 索引...`;

      const scipArgs = [
        shellQuote(effectiveScipBin || "scip-clang"),
        shellQuote(`--compdb-path=${remoteCompdbOut}`),
        shellQuote(`--index-output-path=${remoteScipOut}`),
        "--log-level=info",
      ];
      if (binding.jobs && binding.jobs > 0) {
        scipArgs.push(`--jobs=${binding.jobs}`);
      }
      const fullCmd = `cd ${shellQuote(projectRoot)} && ${scipArgs.join(" ")}`;
      logLine(`执行命令: ${fullCmd}`);

      const execRes = await session.exec(
        fullCmd,
        (line, stream) => {
          if (rawDiagLines.length < 4000) rawDiagLines.push(line);
          logLine(stream === "stderr" ? `[stderr] ${line}` : line);
        },
        { timeoutMs: REMOTE_SCIP_INDEX_TIMEOUT_MS }
      );

      // Fallback capture if a mock/transport returned stdout/stderr without streaming line callbacks
      if (rawDiagLines.length === 0) {
        for (const l of `${execRes.stdout}\n${execRes.stderr}`.split(/\r?\n/)) {
          if (l.trim()) rawDiagLines.push(l);
        }
      }
      const diag = parseScipDiagnostics(rawDiagLines);
      if (diag.totalCompileEntries !== undefined) job.totalCompileEntries = diag.totalCompileEntries;
      if (diag.failedFiles.length > 0) job.failedFiles = diag.failedFiles;
      if (diag.missingHeaders.length > 0) job.missingHeaders = diag.missingHeaders;

      // Verify output .scip file exists even if scip-clang exited non-zero on partial compilation errors
      const checkFile = await session.exec(
        `if [ -s ${shellQuote(remoteScipOut)} ]; then echo EXISTS; else echo MISSING; fi`
      );
      if (!checkFile.stdout.includes("EXISTS")) {
        throw new Error(
          `远端未产出有效 .scip 文件 (exit=${execRes.code})：${execRes.stderr.slice(-400) || execRes.stdout.slice(-400)}`
        );
      }
      if (execRes.code !== 0) {
        logLine(`警告：scip-clang 返回码 ${execRes.code}（部分文件可能编译失败），但已生成有效 .scip，继续拉取入库`);
      }

      // 4. Download .scip artifact directly back over SFTP (no reverse network connectivity required)
      job.state = "downloading_scip";
      job.percent = 84;
      job.currentStep = "正在通过 SFTP 拉取 .scip 索引回 MCP 服务端...";
      logLine(job.currentStep);

      const scipBuf = await session.downloadBuffer(remoteScipOut);
      if (!scipBuf || scipBuf.length === 0) {
        throw new Error("拉取到的 .scip 文件为空");
      }
      logLine(`拉取完成 (${(scipBuf.length / 1024).toFixed(1)} KB)，清理远端临时文件...`);

      // Clean up temporary remote artifacts safely
      await session
        .exec(`rm -f ${shellQuote(remoteScipOut)} ${shellQuote(remoteCompdbOut)}`, undefined, {
          timeoutMs: REMOTE_QUICK_CMD_TIMEOUT_MS,
        })
        .catch(() => {});
      tempCleaned = true;

      // 5. Import directly into SQLite WAL ScipIndexStore
      job.state = "importing";
      job.percent = 94;
      job.currentStep = `正在写入 SQLite WAL 索引库 (${binding.repoId}@${binding.branch} · ${binding.variant})...`;
      logLine(job.currentStep);

      const imported = this.scipStore.importScipBuffer(
        binding.repoId,
        scipBuf,
        commitSha,
        binding.branch,
        binding.variant
      );

      // 5b. Optional: collect & import CMake deps.dot target dependency graph
      await this.collectAndImportCmakeDeps(
        session,
        {
          repoId: binding.repoId,
          branch: binding.branch,
          variant: binding.variant,
          commitSha,
          workDir,
          tag: job.jobId,
          buildDir: path.posix.dirname(resolvedCompdbPath),
          searchRoot: projectRoot,
        },
        logLine
      );
      job.symbolCount = imported.symbolCount;
      job.occurrenceCount = imported.occurrenceCount;
      job.state = "completed";
      job.percent = 100;
      job.finishedAt = new Date().toISOString();
      job.currentStep = `远程 SCIP L2 入库完成：${imported.symbolCount} 符号 · ${imported.occurrenceCount} 引用 (${binding.variant})`;
      logLine(job.currentStep);

      this.onScipImported?.({
        repoId: binding.repoId,
        branch: binding.branch,
        variant: binding.variant,
        commitSha,
      });
    } catch (err) {
      job.state = "failed";
      job.error = jobHandle.cancelled
        ? "任务已被管理员中止"
        : err instanceof Error
          ? err.message
          : String(err);
      job.finishedAt = new Date().toISOString();
      job.currentStep = jobHandle.cancelled ? "任务已中止" : `远程索引失败: ${job.error}`;
      logLine(`错误: ${job.error}`);
    } finally {
      if (session && !tempCleaned && !jobHandle.cancelled && (remoteScipOut || remoteCompdbOut)) {
        const toRemove = [remoteScipOut, remoteCompdbOut].filter(Boolean).map(shellQuote).join(" ");
        if (toRemove) {
          await session
            .exec(`rm -f ${toRemove}`, undefined, { timeoutMs: 15_000 })
            .catch(() => {});
        }
      }
      session?.close();
      this.activeByTarget.delete(targetKey);
      this.activeHandlesByJobId.delete(job.jobId);
      this.recentJobs.unshift({ ...job, logs: [...job.logs] });
      if (this.recentJobs.length > 40) this.recentJobs.pop();
      this.emit("scip_job_finished", { ...job, logs: [...job.logs] });
    }

    return { ...job, logs: [...job.logs] };
  }

  /**
   * Executes a Full-Source Build Group:
   * - Connects SSH once and auto-deploys scip-clang if missing
   * - Runs optional full-source syncCommand & buildCommand ONCE (unless skipBuild/onlyRepoId is set)
   * - Iterates over each checked module repository with fault isolation: downloads and rewrites
   *   compile_commands.json locally on the MCP server, invokes scip-clang remotely, pulls .scip
   *   over SFTP, imports into SQLite WAL, and triggers onScipImported linkage.
   */
  async triggerFullBuildGroup(
    groupId: string,
    overrides: {
      skipBuild?: boolean;
      onlyRepoId?: string;
      sample?: number;
      trigger?: "manual" | "scheduled";
    } = {}
  ): Promise<RemoteScipJob> {
    const group = this.store.getFullBuild(groupId);
    if (!group) {
      throw new Error(`全量源码构建组不存在: ${groupId}`);
    }
    const node = this.store.getNodeInternal(group.nodeId);
    if (!node) {
      throw new Error(`关联的远端编译机不存在: ${group.nodeId}`);
    }

    const targetModules = overrides.onlyRepoId
      ? group.modules.filter((m) => m.repoId === overrides.onlyRepoId)
      : group.modules;
    if (targetModules.length === 0) {
      throw new Error(
        overrides.onlyRepoId
          ? `构建组中未找到仓库 ${overrides.onlyRepoId}`
          : "全量源码构建组未勾选任何模块仓库"
      );
    }

    const targetKey = `full:${group.id}`;
    const existing = this.activeByTarget.get(targetKey);
    if (existing) {
      return { ...existing, logs: [...existing.logs] };
    }

    const skipBuild = Boolean(overrides.skipBuild || overrides.onlyRepoId);
    const job: RemoteScipJob = {
      jobId: `full-${crypto.randomBytes(4).toString("hex")}`,
      kind: "full_build",
      groupId: group.id,
      groupName: group.name,
      trigger: overrides.trigger ?? "manual",
      skipBuild,
      repoId:
        targetModules.length === 1
          ? targetModules[0].repoId
          : `${group.name} (${targetModules.length} 个模块)`,
      branch:
        targetModules.length === 1 ? targetModules[0].branch : `${targetModules.length} 仓批量`,
      variant: group.variant,
      nodeId: node.id,
      nodeName: node.name,
      state: "queued",
      percent: 4,
      currentStep: `准备连接远端编译机 ${node.name} 执行全量构建组「${group.name}」...`,
      startedAt: new Date().toISOString(),
      moduleResults: [],
      logs: [],
    };

    this.activeByTarget.set(targetKey, job);
    const jobHandle: { job: RemoteScipJob; session?: RemoteSshSession; cancelled: boolean } = {
      job,
      cancelled: false,
    };
    this.activeHandlesByJobId.set(job.jobId, jobHandle);
    this.emitProgress(job);

    const allDiagLines: string[] = [];
    const logLine = (line: string) => {
      const ts = new Date().toTimeString().slice(0, 8);
      job.logs.push(`[${ts}] ${line}`);
      if (job.logs.length > 300) job.logs.shift();
      this.emitProgress(job);
    };

    let session: RemoteSshSession | undefined;

    try {
      // 1. Connect SSH once
      job.state = "connecting";
      job.percent = 8;
      job.currentStep = `正在建立 SSH 连接: ${node.username}@${node.host}:${node.port}`;
      logLine(job.currentStep);

      const creds = this.store.decryptNodeCredentials(node);
      session = await this.transport.connect(node, creds);
      jobHandle.session = session;
      if (jobHandle.cancelled) throw new Error("任务已被管理员中止");
      logLine("SSH 连接成功");

      // 1a. Resolve built-in workspace layout: <workDir>/full/<groupId>
      const workDir = await this.resolveRemoteWorkDir(session, node.workDir, true);
      const fullRoot = group.workspaceRoot.trim()
        ? group.workspaceRoot.trim().replace(/\/+$/, "")
        : `${workDir}/full/${group.id}`;
      await session.exec(`mkdir -p ${shellQuote(fullRoot)}`);
      logLine(`全量源码工作目录: ${fullRoot}`);

      // 2. Ensure scip-clang exists (auto-deploy once if missing)
      const effectiveScipBin = await this.ensureRemoteScipBinary(session, node, job, logLine);

      // 3. Run full-source sync + full-source build ONCE unless skipped
      const fullGitCred = this.resolveBestGitCredForBuild(targetModules[0]?.repoId);
      const fullPlatform = this.resolvePlatformEnv(group.variant);
      if (!skipBuild) {
        if (group.syncCommand && group.syncCommand.trim()) {
          job.state = "updating_code";
          job.percent = 18;
          job.currentStep = `正在全量源码目录同步代码 (${fullRoot})...`;
          logLine(`${job.currentStep} -> ${group.syncCommand}`);
          const syncCmd = buildShellCmdInDir(
            fullRoot,
            group.syncCommand,
            node.envSetupCmd,
            fullGitCred,
            fullPlatform
          );
          const syncRes = await session.exec(
            syncCmd,
            (line) => logLine(`[sync] ${line}`),
            { timeoutMs: REMOTE_MODULE_BUILD_TIMEOUT_MS }
          );
          if (syncRes.code !== 0) {
            throw new Error(
              `全量代码同步失败 (exit=${syncRes.code})：${(syncRes.stderr || syncRes.stdout).slice(-400)}`
            );
          }
          logLine("全量代码同步完成");
        }

        const effectiveFullBuildCmd =
          group.buildCommand?.trim() ||
          this.platformsStore?.getByAlias(group.variant)?.fullBuildCommand?.trim() ||
          "";
        if (effectiveFullBuildCmd) {
          job.state = "building";
          job.percent = 28;
          job.currentStep = `正在执行全量源码构建（1 次构建服务 ${targetModules.length} 个模块）...`;
          logLine(`${job.currentStep} -> ${effectiveFullBuildCmd}`);
          const buildCmd = buildShellCmdInDir(
            fullRoot,
            effectiveFullBuildCmd,
            node.envSetupCmd,
            fullGitCred,
            fullPlatform
          );
          const buildRes = await session.exec(
            buildCmd,
            (line) => logLine(`[build] ${line}`),
            { timeoutMs: REMOTE_FULL_BUILD_TIMEOUT_MS }
          );
          if (buildRes.code !== 0) {
            throw new Error(
              `全量源码构建失败 (exit=${buildRes.code})：${(buildRes.stderr || buildRes.stdout).slice(-400)}`
            );
          }
          logLine("全量源码构建完成，开始逐模块生成 SCIP L2 索引");
        } else {
          throw new Error("未配置全量构建命令，请在构建组或「平台管理」中为该平台设置默认全量构建命令");
        }
      } else {
        logLine("已跳过全量构建：直接复用各子模块现有 compile_commands.json 跑 SCIP");
      }

      // 4. Shared caches across modules (no remote Node.js needed!)
      const remoteQnxTarget = await this.detectRemoteQnxTarget(session);
      const driverProbeCache = new Map<string, DriverProbeResult>();
      const rawCompdbCache = new Map<string, RawCompdbEntry[]>();
      const sharedDotCache = new Map<string, { dotText: string; sourcePath: string } | null>();
      let allFullCompdbCandidates: CompdbCandidateFile[] | undefined;

      // 5. Iterate each checked module with per-module fault isolation
      const totalMods = targetModules.length;
      let totalSymbols = 0;
      let totalOccurrences = 0;
      let okCount = 0;
      const results: RemoteFullBuildModuleResult[] = [];

      for (let idx = 0; idx < totalMods; idx++) {
        if (jobHandle.cancelled) throw new Error("任务已被管理员中止");
        const mod = targetModules[idx];
        const basePct = 40 + Math.floor((idx / totalMods) * 56);
        job.state = "indexing";
        job.percent = basePct;
        job.currentStep = `模块 [${idx + 1}/${totalMods}] ${mod.repoId}@${mod.branch}：正在生成 SCIP L2...`;
        logLine(`--- 开始索引模块 [${idx + 1}/${totalMods}] ${mod.repoId}@${mod.branch} ---`);

        const moduleRoot = mod.modulePath.trim()
          ? resolveRemotePosixPath(fullRoot, mod.modulePath)
          : await this.autoFindRemoteModuleDir(session, fullRoot, mod.repoId);
        const modShortName = mod.repoId.split("/").pop() || mod.repoId;

        let usingSharedCompdb = false;
        let compdbPath = mod.compdbPath.trim()
          ? resolveRemotePosixPath(fullRoot, mod.compdbPath)
          : "";
        if (!compdbPath) {
          // 1) Look inside moduleRoot first (filtering out tests/third_party & preferring platform variant)
          const autoModCompdb = await this.autoFindRemoteCompdb(session, moduleRoot, 4, {
            variant: group.variant,
            moduleName: modShortName,
            preferDir: moduleRoot,
          });
          if (autoModCompdb) {
            compdbPath = autoModCompdb;
            logLine(`[${mod.repoId}] 自动发现模块 compile_commands.json: ${compdbPath}`);
          } else if (group.sharedCompdbPath?.trim()) {
            compdbPath = resolveRemotePosixPath(fullRoot, group.sharedCompdbPath);
            usingSharedCompdb = true;
          } else {
            // 2) Scan fullRoot once for out-of-tree module compdb (e.g. out/qnx/lpCanEngine/compile_commands.json) or shared top-level compdb
            if (allFullCompdbCandidates === undefined) {
              allFullCompdbCandidates = await this.listRemoteCompdbCandidates(session, fullRoot, 5);
            }
            const modShortLower = modShortName.toLowerCase();
            const outOfTreeForMod = allFullCompdbCandidates.filter((c) =>
              c.path.toLowerCase().split("/").some((seg) => seg === modShortLower || seg.includes(modShortLower))
            );
            const matchedOutOfTree = pickBestCompdbCandidate(outOfTreeForMod, {
              variant: group.variant,
              moduleName: modShortName,
            });
            if (matchedOutOfTree) {
              compdbPath = matchedOutOfTree;
              logLine(`[${mod.repoId}] 自动匹配 Out-of-tree compile_commands.json: ${compdbPath}`);
            } else {
              const sharedCand = pickBestCompdbCandidate(allFullCompdbCandidates, {
                variant: group.variant,
              });
              if (sharedCand) {
                compdbPath = sharedCand;
                usingSharedCompdb = true;
                logLine(`[${mod.repoId}] 复用顶层共享 compile_commands.json 切片: ${compdbPath}`);
              }
            }
          }
        }

        if (!compdbPath) {
          const errMsg = `未在 ${moduleRoot} 或全量工作目录下找到 compile_commands.json`;
          logLine(`[${mod.repoId}] 跳过：${errMsg}`);
          results.push({ repoId: mod.repoId, branch: mod.branch, state: "failed", error: errMsg });
          job.moduleResults = [...results];
          this.emitProgress(job);
          continue;
        }

        const modTag = `${job.jobId}-${idx}`;
        const remoteCompdbOut = `${workDir}/tmp/${modTag}.clang.json`;
        const remoteScipOut = `${workDir}/tmp/${modTag}.scip`;
        const modDiagLines: string[] = [];

        try {
          let commitSha = "unknown";
          try {
            const shaRes = await session.exec(
              `git -C ${shellQuote(moduleRoot)} rev-parse --short HEAD 2>/dev/null || true`
            );
            const parsedSha = shaRes.stdout.trim().split(/\r?\n/)[0]?.trim();
            if (parsedSha && /^[0-9a-f]{6,40}$/i.test(parsedSha)) commitSha = parsedSha;
          } catch {
            // non-fatal
          }

          const conv = await this.downloadAndConvertCompdb(
            session,
            {
              remoteCompdbPath: compdbPath,
              remoteCompdbOut,
              projectRoot: moduleRoot,
              explicitTarget: group.targetTriple || node.defaultTarget,
              explicitSysroot: group.sysroot || node.defaultSysroot,
              remoteQnxTarget,
              onlyInProjectRoot: usingSharedCompdb,
              extraArgs: [...(group.extraArgs ?? []), ...(mod.extraArgs ?? [])],
              sampleLimit: overrides.sample,
              probeCache: driverProbeCache,
              rawCompdbCache,
            },
            (msg) => logLine(`[${mod.repoId}] ${msg}`)
          );
          modDiagLines.push(conv.summaryLine);
          allDiagLines.push(conv.summaryLine);

          const scipArgs = [
            shellQuote(effectiveScipBin || "scip-clang"),
            shellQuote(`--compdb-path=${remoteCompdbOut}`),
            shellQuote(`--index-output-path=${remoteScipOut}`),
            "--log-level=info",
          ];
          if (group.jobs && group.jobs > 0) scipArgs.push(`--jobs=${group.jobs}`);
          const scipCmd = `cd ${shellQuote(moduleRoot)} && ${scipArgs.join(" ")}`;

          const execRes = await session.exec(
            scipCmd,
            (line, stream) => {
              if (modDiagLines.length < 2000) modDiagLines.push(line);
              if (allDiagLines.length < 4000) allDiagLines.push(line);
              logLine(`[${mod.repoId}]${stream === "stderr" ? " [stderr]" : ""} ${line}`);
            },
            { timeoutMs: REMOTE_SCIP_INDEX_TIMEOUT_MS }
          );
          if (modDiagLines.length === 0) {
            for (const l of `${execRes.stdout}\n${execRes.stderr}`.split(/\r?\n/)) {
              if (l.trim()) {
                modDiagLines.push(l);
                allDiagLines.push(l);
              }
            }
          }
          const modDiag = parseScipDiagnostics(modDiagLines);

          const checkFile = await session.exec(
            `if [ -s ${shellQuote(remoteScipOut)} ]; then echo EXISTS; else echo MISSING; fi`
          );
          if (!checkFile.stdout.includes("EXISTS")) {
            throw new Error(
              `未产出有效 .scip 文件 (exit=${execRes.code})：${(execRes.stderr || execRes.stdout).slice(-300)}`
            );
          }

          const scipBuf = await session.downloadBuffer(remoteScipOut);
          await session
            .exec(`rm -f ${shellQuote(remoteScipOut)} ${shellQuote(remoteCompdbOut)}`)
            .catch(() => {});
          if (!scipBuf || scipBuf.length === 0) {
            throw new Error("拉取到的 .scip 文件为空");
          }

          const imported = this.scipStore.importScipBuffer(
            mod.repoId,
            scipBuf,
            commitSha,
            mod.branch,
            group.variant
          );

          await this.collectAndImportCmakeDeps(
            session,
            {
              repoId: mod.repoId,
              branch: mod.branch,
              variant: group.variant,
              commitSha,
              workDir,
              tag: modTag,
              buildDir: path.posix.dirname(compdbPath),
              searchRoot: usingSharedCompdb ? fullRoot : moduleRoot,
              sharedDotCache,
            },
            (msg) => logLine(`[${mod.repoId}] ${msg}`)
          );
          okCount += 1;
          totalSymbols += imported.symbolCount;
          totalOccurrences += imported.occurrenceCount;

          results.push({
            repoId: mod.repoId,
            branch: mod.branch,
            state: "completed",
            commitSha,
            symbolCount: imported.symbolCount,
            occurrenceCount: imported.occurrenceCount,
            failedFileCount: modDiag.failedFiles.length,
            missingHeaderCount: modDiag.missingHeaders.length,
          });
          logLine(
            `[${mod.repoId}] 入库成功：${imported.symbolCount} 符号 / ${imported.occurrenceCount} 引用`
          );

          this.onScipImported?.({
            repoId: mod.repoId,
            branch: mod.branch,
            variant: group.variant,
            commitSha,
          });
        } catch (modErr) {
          const errMsg = modErr instanceof Error ? modErr.message : String(modErr);
          await session
            .exec(`rm -f ${shellQuote(remoteScipOut)} ${shellQuote(remoteCompdbOut)}`)
            .catch(() => {});
          logLine(`[${mod.repoId}] 失败（已跳过继续下一模块）：${errMsg}`);
          results.push({
            repoId: mod.repoId,
            branch: mod.branch,
            state: "failed",
            error: errMsg,
          });
        }

        job.moduleResults = [...results];
        job.symbolCount = totalSymbols;
        job.occurrenceCount = totalOccurrences;
        this.emitProgress(job);
      }

      const aggDiag = parseScipDiagnostics(allDiagLines);
      if (aggDiag.totalCompileEntries !== undefined) job.totalCompileEntries = aggDiag.totalCompileEntries;
      if (aggDiag.failedFiles.length > 0) job.failedFiles = aggDiag.failedFiles;
      if (aggDiag.missingHeaders.length > 0) job.missingHeaders = aggDiag.missingHeaders;

      const failCount = results.length - okCount;
      job.finishedAt = new Date().toISOString();
      if (okCount === 0) {
        job.state = "failed";
        job.error = `全部 ${results.length} 个模块均未产出有效 SCIP 索引`;
        job.currentStep = job.error;
      } else {
        job.state = "completed";
        job.percent = 100;
        job.currentStep =
          failCount > 0
            ? `全量构建组部分完成：${okCount}/${results.length} 模块成功（${failCount} 个失败）· 累计 ${totalSymbols} 符号`
            : `全量构建组完成：${okCount}/${results.length} 模块全部入库 · 累计 ${totalSymbols} 符号`;
      }
      logLine(job.currentStep);
    } catch (err) {
      job.state = "failed";
      job.error = jobHandle.cancelled
        ? "任务已被管理员中止"
        : err instanceof Error
          ? err.message
          : String(err);
      job.finishedAt = new Date().toISOString();
      job.currentStep = jobHandle.cancelled ? "任务已中止" : `全量构建组失败: ${job.error}`;
      logLine(`错误: ${job.error}`);
    } finally {
      session?.close();
      this.activeByTarget.delete(targetKey);
      this.activeHandlesByJobId.delete(job.jobId);
      this.recentJobs.unshift({ ...job, logs: [...job.logs] });
      if (this.recentJobs.length > 40) this.recentJobs.pop();
      this.emit("scip_job_finished", { ...job, logs: [...job.logs] });
    }

    return { ...job, logs: [...job.logs] };
  }

  private emitProgress(job: RemoteScipJob): void {
    this.emit("scip_job_progress", { ...job, logs: [...job.logs] });
  }
}
