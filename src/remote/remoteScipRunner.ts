import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client as Ssh2Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { ScipIndexStore } from "../code/scipStore.js";
import type { GitCredentialsStore } from "../storage/gitCredentialsStore.js";
import type { PlatformsStore } from "../storage/platformsStore.js";
import type {
  RemoteBuildNode,
  RemoteFullBuildModuleResult,
  RemoteScipFailedFile,
  RemoteScipJob,
  RemoteScipMissingHeader,
  RepoConfig,
} from "../types.js";
import type { RemoteNodesStore } from "./remoteNodesStore.js";
import {
  convertCompileCommandsAsync,
  parseDriverIncludesOutput,
  parseDriverMacrosOutput,
  type DriverProbeResult,
  type RawCompdbEntry,
} from "./compdbRewriter.js";

const NOISE_PATH_SEGMENTS = new Set([
  "third_party",
  "3rdparty",
  "vendor",
  "test",
  "tests",
  "unittest",
  "unittests",
  "ut",
  "benchmark",
  "benchmarks",
  "example",
  "examples",
  "mock",
  "mocks",
  "node_modules",
  ".git",
]);

export interface CompdbCandidateFile {
  path: string;
  mtime: number;
}

/**
 * Ranks discovered `compile_commands.json` candidates to avoid picking test/third_party files
 * or the wrong platform in multi-platform repositories, while preferring newest mtime on ties.
 */
export function pickBestCompdbCandidate(
  candidates: CompdbCandidateFile[],
  opts: { variant?: string; moduleName?: string; preferDir?: string } = {}
): string | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  const variantLower = (opts.variant ?? "").trim().toLowerCase();
  const moduleLower = (opts.moduleName ?? "").trim().toLowerCase();
  const preferNorm = opts.preferDir ? path.posix.normalize(opts.preferDir).replace(/\/+$/, "") : "";

  let best: CompdbCandidateFile | undefined;
  let bestScore = -Infinity;

  for (const cand of candidates) {
    const norm = path.posix.normalize(cand.path);
    const segments = norm.toLowerCase().split("/").filter(Boolean);
    const isNoise = segments.some((s) => NOISE_PATH_SEGMENTS.has(s));

    let score = isNoise ? 0 : 1000;
    if (preferNorm && (norm.startsWith(`${preferNorm}/`) || norm === preferNorm)) {
      score += 300;
    }
    if (
      moduleLower &&
      segments.some((s) => s === moduleLower || s.includes(moduleLower))
    ) {
      score += 250;
    }
    if (
      variantLower &&
      variantLower !== "default" &&
      segments.some((s) => s === variantLower || s.includes(variantLower))
    ) {
      score += 200;
    }
    if (segments.some((s) => s === "build" || s === "out" || s.startsWith("build_") || s.startsWith("build-"))) {
      score += 20;
    }

    if (score > bestScore || (score === bestScore && best && cand.mtime > best.mtime)) {
      bestScore = score;
      best = cand;
    }
  }
  return best?.path;
}

function parseFindCompdbLines(stdout: string): CompdbCandidateFile[] {
  const out: CompdbCandidateFile[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+(?:\.\d+)?)\s+(\/.+)$/.exec(line);
    const filePath = m ? m[2].trim() : line.startsWith("/") ? line : "";
    const mtime = m ? Number(m[1]) || 0 : 0;
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    out.push({ path: filePath, mtime });
  }
  return out;
}

/**
 * POSIX-safe single-quote escaping preventing shell injection on remote Linux hosts.
 */
export function shellQuote(arg: string): string {
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

export interface RemoteExecResult {
  code: number;
  stdout: string;
  stderr: string;
}

export interface RemoteSshSession {
  exec(
    command: string,
    onLine?: (line: string, stream: "stdout" | "stderr") => void
  ): Promise<RemoteExecResult>;
  uploadBuffer(remotePath: string, data: Buffer): Promise<void>;
  uploadFile?(remotePath: string, localPath: string): Promise<void>;
  downloadBuffer(remotePath: string): Promise<Buffer>;
  close(): void;
}

export interface LocalScipBinaryInfo {
  name: string;
  sizeBytes: number;
  sizeMb: string;
  isBundle: boolean;
  hint: string;
}

export interface DeployScipBinaryResult {
  ok: boolean;
  nodeId: string;
  binaryName: string;
  remotePath: string;
  installDir?: string;
  isBundle?: boolean;
  sizeBytes: number;
  executableOk: boolean;
  versionOutput?: string;
  glibcWarning?: string;
  error?: string;
}

export interface ScipDiagnosticsSummary {
  totalCompileEntries?: number;
  failedFiles: RemoteScipFailedFile[];
  missingHeaders: RemoteScipMissingHeader[];
}

const ANSI_ESC_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const CLANG_ERR_RE =
  /^([^\s:]+\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|mm)):(\d+)(?::\d+)?:\s*(?:fatal\s+)?error:\s*(.+)$/i;
const MISSING_HEADER_RE = /['"]([^'"]+)['"]\s+file not found/i;
const COMPDB_COUNT_RE = /处理条数:\s*(\d+)\s*\/\s*(\d+)/;

/**
 * Parses Clang / scip-clang stdout & stderr lines into structured failure summaries:
 * - failedFiles: per-file first error + error count (max 60 files)
 * - missingHeaders: missing `#include` headers ranked by frequency (max 25 headers)
 * - totalCompileEntries: parsed from qnx-scip-index.mjs summary when present
 */
export function parseScipDiagnostics(rawLines: string[]): ScipDiagnosticsSummary {
  let totalCompileEntries: number | undefined;
  const fileMap = new Map<string, RemoteScipFailedFile>();
  const headerMap = new Map<string, { count: number; files: Set<string> }>();

  for (const raw of rawLines) {
    const line = raw
      .replace(ANSI_ESC_RE, "")
      .replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, "")
      .replace(/^\[stderr\]\s*/, "")
      .trim();
    if (!line) continue;

    const countMatch = COMPDB_COUNT_RE.exec(line);
    if (countMatch) {
      totalCompileEntries = Number(countMatch[1]);
      continue;
    }

    const errMatch = CLANG_ERR_RE.exec(line);
    if (errMatch) {
      const file = errMatch[1].replace(/\\/g, "/");
      const lineNo = Number(errMatch[2]) || undefined;
      const reason = errMatch[3].trim().slice(0, 220);

      const existing = fileMap.get(file);
      if (existing) {
        existing.count += 1;
      } else {
        fileMap.set(file, { file, line: lineNo, reason, count: 1 });
      }

      const hdrMatch = MISSING_HEADER_RE.exec(reason);
      if (hdrMatch) {
        const hdr = hdrMatch[1].trim();
        const entry = headerMap.get(hdr) ?? { count: 0, files: new Set<string>() };
        entry.count += 1;
        if (entry.files.size < 5) entry.files.add(file);
        headerMap.set(hdr, entry);
      }
      continue;
    }

    // Also catch missing-header lines without a standard file:line prefix
    const standaloneHdr = MISSING_HEADER_RE.exec(line);
    if (standaloneHdr) {
      const hdr = standaloneHdr[1].trim();
      const entry = headerMap.get(hdr) ?? { count: 0, files: new Set<string>() };
      entry.count += 1;
      headerMap.set(hdr, entry);
    }
  }

  const failedFiles = [...fileMap.values()]
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .slice(0, 60);

  const missingHeaders: RemoteScipMissingHeader[] = [...headerMap.entries()]
    .map(([header, info]) => ({
      header,
      count: info.count,
      sampleFiles: [...info.files],
    }))
    .sort((a, b) => b.count - a.count || a.header.localeCompare(b.header))
    .slice(0, 25);

  return { totalCompileEntries, failedFiles, missingHeaders };
}

function formatLocalDateTime(now: Date): { ymd: string; hm: string } {
  const pad = (n: number) => String(n).padStart(2, "0");
  const ymd = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const hm = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
  return { ymd, hm };
}

export interface RemoteSshTransport {
  connect(node: RemoteBuildNode, creds: { secret?: string; passphrase?: string }): Promise<RemoteSshSession>;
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

function expandHomeDir(p: string): string {
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/**
 * Production SSH2 + SFTP transport (works identically on Windows and Linux hosts, zero native addons).
 */
export class Ssh2Transport implements RemoteSshTransport {
  async connect(
    node: RemoteBuildNode,
    creds: { secret?: string; passphrase?: string }
  ): Promise<RemoteSshSession> {
    const connCfg: ConnectConfig = {
      host: node.host,
      port: node.port || 22,
      username: node.username,
      readyTimeout: 15_000,
      keepaliveInterval: 15_000,
    };

    if (node.authType === "password") {
      if (!creds.secret) {
        throw new Error(`远端节点 ${node.name} 未配置 SSH 登录密码`);
      }
      connCfg.password = creds.secret;
    } else {
      if (creds.secret && creds.secret.includes("BEGIN ")) {
        connCfg.privateKey = creds.secret;
      } else {
        const keyPath = expandHomeDir(
          node.privateKeyPath || path.join(os.homedir(), ".ssh", "id_rsa")
        );
        if (!fs.existsSync(keyPath)) {
          throw new Error(`找不到 SSH 私钥文件: ${keyPath}`);
        }
        connCfg.privateKey = fs.readFileSync(keyPath);
      }
      if (creds.passphrase) {
        connCfg.passphrase = creds.passphrase;
      }
    }

    const client = new Ssh2Client();
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        client.removeAllListeners();
        reject(err);
      };
      client.once("ready", () => {
        client.removeListener("error", onError);
        resolve();
      });
      client.once("error", onError);
      client.connect(connCfg);
    });

    let cachedSftp: SFTPWrapper | null = null;
    const getSftp = (): Promise<SFTPWrapper> => {
      if (cachedSftp) return Promise.resolve(cachedSftp);
      return new Promise<SFTPWrapper>((resolve, reject) => {
        client.sftp((err, sftp) => {
          if (err) reject(err);
          else {
            cachedSftp = sftp;
            resolve(sftp);
          }
        });
      });
    };

    return {
      exec(command, onLine) {
        return new Promise<RemoteExecResult>((resolve, reject) => {
          client.exec(command, (err, stream) => {
            if (err) {
              reject(err);
              return;
            }
            let stdout = "";
            let stderr = "";
            let outBuf = "";
            let errBuf = "";

            const flushLines = (chunk: string, isErr: boolean) => {
              if (isErr) {
                stderr += chunk;
                errBuf += chunk;
                const lines = errBuf.split(/\r?\n/);
                errBuf = lines.pop() ?? "";
                for (const l of lines) if (l.trim()) onLine?.(l, "stderr");
              } else {
                stdout += chunk;
                outBuf += chunk;
                const lines = outBuf.split(/\r?\n/);
                outBuf = lines.pop() ?? "";
                for (const l of lines) if (l.trim()) onLine?.(l, "stdout");
              }
            };

            stream.on("data", (d: Buffer) => flushLines(d.toString("utf8"), false));
            stream.stderr.on("data", (d: Buffer) => flushLines(d.toString("utf8"), true));
            stream.on("close", (code: number | null) => {
              if (outBuf.trim()) onLine?.(outBuf, "stdout");
              if (errBuf.trim()) onLine?.(errBuf, "stderr");
              resolve({ code: code ?? 0, stdout, stderr });
            });
            stream.on("error", reject);
          });
        });
      },

      async uploadBuffer(remotePath: string, data: Buffer): Promise<void> {
        const sftp = await getSftp();
        await new Promise<void>((resolve, reject) => {
          const ws = sftp.createWriteStream(remotePath, { mode: 0o755 });
          ws.once("close", () => resolve());
          ws.once("error", reject);
          ws.end(data);
        });
      },

      async uploadFile(remotePath: string, localPath: string): Promise<void> {
        const sftp = await getSftp();
        await new Promise<void>((resolve, reject) => {
          const rs = fs.createReadStream(localPath);
          const ws = sftp.createWriteStream(remotePath, { mode: 0o755 });
          rs.once("error", reject);
          ws.once("error", reject);
          ws.once("close", () => resolve());
          rs.pipe(ws);
        });
      },

      async downloadBuffer(remotePath: string): Promise<Buffer> {
        const sftp = await getSftp();
        return new Promise<Buffer>((resolve, reject) => {
          const chunks: Buffer[] = [];
          const rs = sftp.createReadStream(remotePath);
          rs.on("data", (c: Buffer) => chunks.push(c));
          rs.once("end", () => resolve(Buffer.concat(chunks)));
          rs.once("error", reject);
        });
      },

      close() {
        try {
          client.end();
        } catch {
          // ignore
        }
      },
    };
  }
}

function resolveDefaultToolsBinDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..", "tools", "bin");
  if (fs.existsSync(candidate)) return candidate;
  return path.resolve(process.cwd(), "tools", "bin");
}

function isTarGzBundle(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".tar.gz") || lower.endsWith(".tgz");
}

function stripTarGzExt(fileName: string): string {
  return fileName.replace(/\.(?:tar\.gz|tgz)$/i, "");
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

function inferBinaryHint(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (isTarGzBundle(fileName)) {
    if (lower.includes("glibc2.31") || lower.includes("glibc-2.31")) {
      return "推荐 · 仓库内置完整目录包（glibc >= 2.31，含 Clang 内建头与 run-scip-clang）";
    }
    return "完整目录压缩包（远端自动解压保留目录并定位 run-scip-clang）";
  }
  if (lower.includes("v0.3") || lower.includes("0.3.")) {
    return "单文件低 GLIBC 版（GLIBC <= 2.16，适合极老编译机）";
  }
  if (lower.includes("scip-clang")) {
    return "单文件新版 scip-clang（需 GLIBC >= 2.38，适合 Ubuntu 24.04+）";
  }
  return "本地 tools/bin 二进制";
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

export class RemoteScipRunner extends EventEmitter {
  private readonly store: RemoteNodesStore;
  private readonly scipStore: ScipIndexStore;
  private readonly transport: RemoteSshTransport;
  private readonly onScipImported?: (event: ScipImportedEvent) => void;
  private readonly getRepoConfig?: (repoId: string) => RepoConfig | undefined;
  private readonly gitCredentials?: RemoteGitCredentials;
  private readonly gitCredentialsStore?: GitCredentialsStore;
  private readonly platformsStore?: PlatformsStore;
  private readonly toolsBinDir: string;
  private readonly activeByTarget = new Map<string, RemoteScipJob>();
  private readonly recentJobs: RemoteScipJob[] = [];
  private scheduleTimer?: NodeJS.Timeout;

  constructor(
    store: RemoteNodesStore,
    scipStore: ScipIndexStore,
    options: {
      transport?: RemoteSshTransport;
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
    if (!fs.existsSync(this.toolsBinDir)) return [];
    const results: LocalScipBinaryInfo[] = [];
    for (const entry of fs.readdirSync(this.toolsBinDir, { withFileTypes: true })) {
      if (!entry.isFile()) continue;
      if (entry.name.startsWith(".")) continue;
      if (/\.(md|txt|json|log|sha256|sig|part)$/i.test(entry.name)) continue;
      const fullPath = path.join(this.toolsBinDir, entry.name);
      const stat = fs.statSync(fullPath);
      if (stat.size <= 0) continue;
      results.push({
        name: entry.name,
        sizeBytes: stat.size,
        sizeMb: (stat.size / (1024 * 1024)).toFixed(1),
        isBundle: isTarGzBundle(entry.name),
        hint: inferBinaryHint(entry.name),
      });
    }
    return results.sort((a, b) => {
      // Prioritize repo-bundled .tar.gz packages first, then scip-clang* executables
      const aScore = a.isBundle && a.name.startsWith("scip-clang") ? 0 : a.name.startsWith("scip-clang") ? 1 : 2;
      const bScore = b.isBundle && b.name.startsWith("scip-clang") ? 0 : b.name.startsWith("scip-clang") ? 1 : 2;
      return aScore - bScore || a.name.localeCompare(b.name);
    });
  }

  /**
   * Streams a local scip-clang `.tar.gz` directory bundle or standalone binary from `tools/bin/`
   * over an already-open SSH/SFTP session, unpacks/installs it cleanly, verifies `--version`,
   * and persists the resulting `scipClangPath` back to the node record when executable.
   */
  private async deployBinaryOverSession(
    session: RemoteSshSession,
    node: RemoteBuildNode,
    binaryName: string,
    remoteTargetPath?: string,
    onLog?: (msg: string) => void
  ): Promise<DeployScipBinaryResult> {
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

    const localPath = path.resolve(this.toolsBinDir, cleanName);
    const relCheck = path.relative(this.toolsBinDir, localPath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck) || !fs.existsSync(localPath)) {
      throw new Error(`本地 tools/bin 目录下未找到文件: ${cleanName}`);
    }
    const stat = fs.statSync(localPath);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`无效的分发文件: ${cleanName}`);
    }

    const workDir = await this.resolveRemoteWorkDir(session, node.workDir, false);

    // Branch A: .tar.gz / .tgz directory bundle (preserves Clang builtin headers & run-scip-clang)
    if (isTarGzBundle(cleanName)) {
      const bundleFolder = stripTarGzExt(cleanName);
      let installRoot = `${workDir}/tools`;
      const trimmedTarget = (remoteTargetPath ?? "").trim().replace(/\/+$/, "");
      if (trimmedTarget) {
        if (trimmedTarget.includes("\0") || /[\r\n]/.test(trimmedTarget)) {
          throw new Error("远端目标路径格式无效");
        }
        // If user entered .../run-scip-clang or .../scip-clang, derive parent install root cleanly
        if (trimmedTarget.endsWith("/run-scip-clang") || trimmedTarget.endsWith("/scip-clang")) {
          const parent = path.posix.dirname(trimmedTarget);
          installRoot = path.posix.basename(parent) === bundleFolder ? path.posix.dirname(parent) : parent;
        } else if (path.posix.basename(trimmedTarget) === bundleFolder) {
          installRoot = path.posix.dirname(trimmedTarget);
        } else {
          installRoot = trimmedTarget;
        }
      }
      if (!installRoot || installRoot === ".") installRoot = `${workDir}/tools`;

      const remoteTmpTar = `${installRoot}/.${bundleFolder}.${crypto.randomBytes(3).toString("hex")}.tar.gz`;
      const expectedBundleDir = `${installRoot}/${bundleFolder}`;

      onLog?.(`正在创建远端安装目录 ${installRoot} 并流式上传 ${cleanName} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)...`);
      const mkRes = await session.exec(`mkdir -p ${shellQuote(installRoot)}`);
      if (mkRes.code !== 0) {
        throw new Error(`远端创建目录失败 (${installRoot}): ${mkRes.stderr || mkRes.stdout}`);
      }

      if (session.uploadFile) {
        await session.uploadFile(remoteTmpTar, localPath);
      } else {
        await session.uploadBuffer(remoteTmpTar, fs.readFileSync(localPath));
      }

      onLog?.(`上传完成，正在远端解压目录包至 ${expectedBundleDir}...`);
      const extractCmd = [
        `tar -xzf ${shellQuote(remoteTmpTar)} -C ${shellQuote(installRoot)}`,
        `rm -f ${shellQuote(remoteTmpTar)}`,
        `if [ -f ${shellQuote(`${expectedBundleDir}/run-scip-clang`)} ]; then chmod +x ${shellQuote(`${expectedBundleDir}/run-scip-clang`)}; fi`,
        `if [ -f ${shellQuote(`${expectedBundleDir}/scip-clang`)} ]; then chmod +x ${shellQuote(`${expectedBundleDir}/scip-clang`)}; fi`,
        `if [ -x ${shellQuote(`${expectedBundleDir}/run-scip-clang`)} ]; then echo "ENTRY:${expectedBundleDir}/run-scip-clang"; elif [ -x ${shellQuote(`${expectedBundleDir}/scip-clang`)} ]; then echo "ENTRY:${expectedBundleDir}/scip-clang"; else FOUND=$(find ${shellQuote(installRoot)} -maxdepth 3 \\( -name run-scip-clang -o -name scip-clang \\) -type f 2>/dev/null | head -n 1); if [ -n "$FOUND" ]; then chmod +x "$FOUND"; echo "ENTRY:$FOUND"; fi; fi`,
      ].join(" && ");

      const extractRes = await session.exec(extractCmd);
      if (extractRes.code !== 0) {
        await session.exec(`rm -f ${shellQuote(remoteTmpTar)}`).catch(() => {});
        throw new Error(`远端解压失败: ${extractRes.stderr || extractRes.stdout}`);
      }

      const entryLine = extractRes.stdout
        .split(/\r?\n/)
        .find((l) => l.startsWith("ENTRY:"));
      const resolvedEntry = entryLine
        ? entryLine.slice("ENTRY:".length).trim()
        : `${expectedBundleDir}/run-scip-clang`;

      const verRes = await session.exec(`${shellQuote(resolvedEntry)} --version 2>&1`);
      const versionOutput = (verRes.stdout || verRes.stderr || "").trim().slice(0, 400);
      const glibcMatch = /GLIBC_[\d.]+[^\n]*/i.exec(versionOutput);
      const executableOk = verRes.code === 0 && !glibcMatch;
      const glibcWarning = glibcMatch
        ? `远端 GLIBC 版本偏低（${glibcMatch[0].trim()}），需要 GLIBC >= 2.31（Ubuntu 20.04+）`
        : undefined;

      if (executableOk) {
        this.store.updateNodeScipClangPath(node.id, resolvedEntry);
      }

      return {
        ok: true,
        nodeId: node.id,
        binaryName: cleanName,
        remotePath: resolvedEntry,
        installDir: path.posix.dirname(resolvedEntry),
        isBundle: true,
        sizeBytes: stat.size,
        executableOk,
        versionOutput: versionOutput || undefined,
        glibcWarning,
      };
    }

    // Branch B: Standalone binary executable
    const defaultRemotePath =
      node.scipClangPath && node.scipClangPath.includes("/")
        ? node.scipClangPath
        : `${workDir}/bin/${cleanName}`;
    const targetPath = (remoteTargetPath?.trim() || defaultRemotePath).replace(/\/+$/, "");
    if (!targetPath || targetPath.includes("\0") || /[\r\n]/.test(targetPath)) {
      throw new Error("远端目标路径格式无效");
    }

    const remoteDir = path.posix.dirname(targetPath);
    const remoteTmp = `${targetPath}.part.${crypto.randomBytes(3).toString("hex")}`;

    if (remoteDir && remoteDir !== ".") {
      const mkRes = await session.exec(`mkdir -p ${shellQuote(remoteDir)}`);
      if (mkRes.code !== 0) {
        throw new Error(`远端创建目录失败 (${remoteDir}): ${mkRes.stderr || mkRes.stdout}`);
      }
    }

    if (session.uploadFile) {
      await session.uploadFile(remoteTmp, localPath);
    } else {
      await session.uploadBuffer(remoteTmp, fs.readFileSync(localPath));
    }

    const swapRes = await session.exec(
      `chmod +x ${shellQuote(remoteTmp)} && mv -f ${shellQuote(remoteTmp)} ${shellQuote(targetPath)}`
    );
    if (swapRes.code !== 0) {
      await session.exec(`rm -f ${shellQuote(remoteTmp)}`).catch(() => {});
      throw new Error(`远端授权或落盘失败: ${swapRes.stderr || swapRes.stdout}`);
    }

    const verRes = await session.exec(`${shellQuote(targetPath)} --version 2>&1`);
    const versionOutput = (verRes.stdout || verRes.stderr || "").trim().slice(0, 400);
    const glibcMatch = /GLIBC_[\d.]+[^\n]*/i.exec(versionOutput);
    const executableOk = verRes.code === 0 && !glibcMatch;
    const glibcWarning = glibcMatch
      ? `远端 GLIBC 版本偏低（${glibcMatch[0].trim()}），建议改选仓库内置 glibc 2.31 兼容包重新分发`
      : undefined;

    if (executableOk) {
      this.store.updateNodeScipClangPath(node.id, targetPath);
    }

    return {
      ok: true,
      nodeId: node.id,
      binaryName: cleanName,
      remotePath: targetPath,
      isBundle: false,
      sizeBytes: stat.size,
      executableOk,
      versionOutput: versionOutput || undefined,
      glibcWarning,
    };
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

    try {
      // 1. Connect SSH
      job.state = "connecting";
      job.percent = 12;
      job.currentStep = `正在建立 SSH 连接: ${node.username}@${node.host}:${node.port}`;
      logLine(job.currentStep);

      const creds = this.store.decryptNodeCredentials(node);
      session = await this.transport.connect(node, creds);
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
        const buildRes = await session.exec(buildCmd, (line) => {
          logLine(`[build] ${line}`);
        });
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

      const execRes = await session.exec(fullCmd, (line, stream) => {
        if (rawDiagLines.length < 4000) rawDiagLines.push(line);
        logLine(stream === "stderr" ? `[stderr] ${line}` : line);
      });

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
        .exec(`rm -f ${shellQuote(remoteScipOut)} ${shellQuote(remoteCompdbOut)}`)
        .catch(() => {});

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
      job.error = err instanceof Error ? err.message : String(err);
      job.finishedAt = new Date().toISOString();
      job.currentStep = `远程索引失败: ${job.error}`;
      logLine(`错误: ${job.error}`);
    } finally {
      session?.close();
      this.activeByTarget.delete(targetKey);
      this.recentJobs.unshift({ ...job, logs: [...job.logs] });
      if (this.recentJobs.length > 40) this.recentJobs.pop();
      this.emit("scip_job_finished", { ...job, logs: [...job.logs] });
    }

    return { ...job, logs: [...job.logs] };
  }

  /**
   * Executes a Full-Source Build Group:
   * - Connects SSH once, auto-deploys scip-clang if missing, uploads qnx-scip-index.mjs once
   * - Runs optional full-source syncCommand & buildCommand ONCE (unless skipBuild/onlyRepoId is set)
   * - Iterates over each checked module repository with fault isolation: reads that module's
   *   compile_commands.json (or slices sharedCompdbPath via --only-in-project-root), runs scip-clang,
   *   pulls .scip over SFTP, imports into SQLite WAL, and triggers onScipImported linkage.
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
          const syncRes = await session.exec(syncCmd, (line) => logLine(`[sync] ${line}`));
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
          const buildRes = await session.exec(buildCmd, (line) => logLine(`[build] ${line}`));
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
      let allFullCompdbCandidates: CompdbCandidateFile[] | undefined;

      // 5. Iterate each checked module with per-module fault isolation
      const totalMods = targetModules.length;
      let totalSymbols = 0;
      let totalOccurrences = 0;
      let okCount = 0;
      const results: RemoteFullBuildModuleResult[] = [];

      for (let idx = 0; idx < totalMods; idx++) {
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

          const execRes = await session.exec(scipCmd, (line, stream) => {
            if (modDiagLines.length < 2000) modDiagLines.push(line);
            if (allDiagLines.length < 4000) allDiagLines.push(line);
            logLine(`[${mod.repoId}]${stream === "stderr" ? " [stderr]" : ""} ${line}`);
          });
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
      job.error = err instanceof Error ? err.message : String(err);
      job.finishedAt = new Date().toISOString();
      job.currentStep = `全量构建组失败: ${job.error}`;
      logLine(`错误: ${job.error}`);
    } finally {
      session?.close();
      this.activeByTarget.delete(targetKey);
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
