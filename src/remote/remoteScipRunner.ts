import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client as Ssh2Client, type ConnectConfig, type SFTPWrapper } from "ssh2";
import type { ScipIndexStore } from "../code/scipStore.js";
import type {
  RemoteBuildNode,
  RemoteScipFailedFile,
  RemoteScipJob,
  RemoteScipMissingHeader,
} from "../types.js";
import type { RemoteNodesStore } from "./remoteNodesStore.js";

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
  hint: string;
}

export interface DeployScipBinaryResult {
  ok: boolean;
  nodeId: string;
  binaryName: string;
  remotePath: string;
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
  nodeVersion?: string;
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

function resolveLocalQnxIndexerScript(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..", "scripts", "qnx-scip-index.mjs");
  if (fs.existsSync(candidate)) return candidate;
  return path.resolve(process.cwd(), "scripts", "qnx-scip-index.mjs");
}

function resolveDefaultToolsBinDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..", "tools", "bin");
  if (fs.existsSync(candidate)) return candidate;
  return path.resolve(process.cwd(), "tools", "bin");
}

function inferBinaryHint(fileName: string): string {
  const lower = fileName.toLowerCase();
  if (lower.includes("v0.3") || lower.includes("0.3.")) {
    return "高兼容版（GLIBC <= 2.16，适合 Ubuntu 20.04 / CentOS / 老编译机）";
  }
  if (lower.includes("scip-clang")) {
    return "新版 scip-clang（需 GLIBC >= 2.38，适合 Ubuntu 24.04+）";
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

export class RemoteScipRunner extends EventEmitter {
  private readonly store: RemoteNodesStore;
  private readonly scipStore: ScipIndexStore;
  private readonly transport: RemoteSshTransport;
  private readonly onScipImported?: (event: ScipImportedEvent) => void;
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
      toolsBinDir?: string;
    } = {}
  ) {
    super();
    this.store = store;
    this.scipStore = scipStore;
    this.transport = options.transport ?? new Ssh2Transport();
    this.onScipImported = options.onScipImported;
    this.toolsBinDir = path.resolve(options.toolsBinDir ?? resolveDefaultToolsBinDir());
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
   * Checks all bindings with `scheduleTime` matching `now`'s local HH:MM that haven't run today,
   * marks today's date, and kicks off their remote SCIP jobs. Returns triggered binding IDs.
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
        hint: inferBinaryHint(entry.name),
      });
    }
    return results.sort((a, b) => {
      const aScip = a.name.startsWith("scip-clang") ? 0 : 1;
      const bScip = b.name.startsWith("scip-clang") ? 0 : 1;
      return aScip - bScip || a.name.localeCompare(b.name);
    });
  }

  /**
   * Streams a local binary from `tools/bin/<binaryName>` to a remote Linux build node over SFTP,
   * sets `chmod +x`, atomically swaps it into place, verifies `--version` (flagging GLIBC mismatches),
   * and updates the node's `scipClangPath` when executable.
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

    const localPath = path.resolve(this.toolsBinDir, cleanName);
    const relCheck = path.relative(this.toolsBinDir, localPath);
    if (relCheck.startsWith("..") || path.isAbsolute(relCheck) || !fs.existsSync(localPath)) {
      throw new Error(`本地 tools/bin 目录下未找到二进制文件: ${cleanName}`);
    }
    const stat = fs.statSync(localPath);
    if (!stat.isFile() || stat.size === 0) {
      throw new Error(`无效的二进制文件: ${cleanName}`);
    }

    const defaultRemotePath =
      node.scipClangPath && node.scipClangPath.includes("/")
        ? node.scipClangPath
        : `${(node.workDir || "/tmp/code-mcp-scip").replace(/\/+$/, "")}/bin/${cleanName}`;
    const targetPath = (remoteTargetPath?.trim() || defaultRemotePath).replace(/\/+$/, "");
    if (!targetPath || targetPath.includes("\0") || /[\r\n]/.test(targetPath)) {
      throw new Error("远端目标路径格式无效");
    }

    const remoteDir = path.posix.dirname(targetPath);
    const remoteTmp = `${targetPath}.part.${crypto.randomBytes(3).toString("hex")}`;
    const creds = this.store.decryptNodeCredentials(node);

    let session: RemoteSshSession | undefined;
    try {
      session = await this.transport.connect(node, creds);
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
        ? `远端 GLIBC 版本偏低（${glibcMatch[0].trim()}），建议改选低 GLIBC 兼容版（如 scip-clang-v0.3.3-x86_64-linux）重新分发`
        : undefined;

      if (executableOk) {
        this.store.updateNodeScipClangPath(node.id, targetPath);
      }

      return {
        ok: true,
        nodeId: node.id,
        binaryName: cleanName,
        remotePath: targetPath,
        sizeBytes: stat.size,
        executableOk,
        versionOutput: versionOutput || undefined,
        glibcWarning,
      };
    } catch (err) {
      return {
        ok: false,
        nodeId: node.id,
        binaryName: cleanName,
        remotePath: targetPath,
        sizeBytes: stat.size,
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
    const nodeBin = node.nodePath || "node";
    const scipBin = node.scipClangPath || "scip-clang";

    let session: RemoteSshSession | undefined;
    try {
      session = await this.transport.connect(node, creds);
      const probeParts = [
        `echo "OS:$(uname -srm 2>/dev/null || echo unknown)"`,
        `echo "GLIBC:$(ldd --version 2>&1 | head -n 1 || echo unknown)"`,
        `echo "NODE:$(${shellQuote(nodeBin)} -v 2>&1 || echo MISSING)"`,
        `if [ -x ${shellQuote(scipBin)} ] || command -v ${shellQuote(scipBin)} >/dev/null 2>&1; then echo "SCIP:OK"; else echo "SCIP:MISSING"; fi`,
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
      const nodeVer = pick("NODE:");
      const scipStatus = pick("SCIP:");
      const sysStatus = pick("SYSROOT:");
      return {
        ok: true,
        os: pick("OS:"),
        glibc: pick("GLIBC:"),
        nodeVersion: nodeVer && !nodeVer.includes("MISSING") ? nodeVer : undefined,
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

  async triggerBindingJob(
    bindingId: string,
    overrides: { sample?: number; trigger?: "manual" | "scheduled" } = {}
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
      bindingId: binding.id,
      trigger: overrides.trigger ?? "manual",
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
    const workDir = (node.workDir || "/tmp/code-mcp-scip").replace(/\/+$/, "");
    const remoteScript = `${workDir}/qnx-scip-index.mjs`;
    const remoteCompdbOut = `${workDir}/${job.jobId}.clang.json`;
    const remoteScipOut = `${workDir}/${job.jobId}.scip`;

    try {
      // 1. Connect SSH
      job.state = "connecting";
      job.percent = 12;
      job.currentStep = `正在建立 SSH 连接: ${node.username}@${node.host}:${node.port}`;
      logLine(job.currentStep);

      const creds = this.store.decryptNodeCredentials(node);
      session = await this.transport.connect(node, creds);
      logLine("SSH 连接成功");

      // 1b. Optional Stage 1: Update remote source repository before build/SCIP
      if (binding.autoGitPull) {
        job.state = "updating_code";
        job.percent = 16;
        job.currentStep = `正在远端拉取最新分支代码 (${binding.branch})...`;
        logLine(job.currentStep);
        const pullCmd = [
          `git -C ${shellQuote(binding.remoteProjectRoot)} fetch --prune origin ${shellQuote(binding.branch)}`,
          `git -C ${shellQuote(binding.remoteProjectRoot)} checkout ${shellQuote(binding.branch)}`,
          `git -C ${shellQuote(binding.remoteProjectRoot)} pull --ff-only origin ${shellQuote(binding.branch)}`,
        ].join(" && ");
        const pullRes = await session.exec(pullCmd, (line, stream) => {
          logLine(stream === "stderr" ? `[git] ${line}` : `[git] ${line}`);
        });
        if (pullRes.code !== 0) {
          throw new Error(
            `远端代码拉取失败 (exit=${pullRes.code})：${(pullRes.stderr || pullRes.stdout).slice(-400)}`
          );
        }
        logLine("远端代码已更新至最新提交");
      }

      // 1c. Optional Stage 2: Execute remote build command to refresh compile_commands.json
      if (binding.remoteBuildCommand && binding.remoteBuildCommand.trim()) {
        job.state = "building";
        job.percent = 22;
        job.currentStep = "正在远端执行前置构建命令（刷新 compile_commands.json）...";
        logLine(`${job.currentStep} -> ${binding.remoteBuildCommand}`);
        const buildCmd = `cd ${shellQuote(binding.remoteProjectRoot)} && ${binding.remoteBuildCommand}`;
        const buildRes = await session.exec(buildCmd, (line, stream) => {
          logLine(stream === "stderr" ? `[build] ${line}` : `[build] ${line}`);
        });
        if (buildRes.code !== 0) {
          throw new Error(
            `远端构建命令失败 (exit=${buildRes.code})：${(buildRes.stderr || buildRes.stdout).slice(-400)}`
          );
        }
        logLine("远端前置构建完成");
      }

      // 2. Upload latest qnx-scip-index.mjs via SFTP
      job.state = "uploading_script";
      job.percent = 30;
      job.currentStep = `正在推送最新索引脚本至 ${remoteScript}`;
      logLine(job.currentStep);

      await session.exec(`mkdir -p ${shellQuote(workDir)}`);
      const localScriptPath = resolveLocalQnxIndexerScript();
      const scriptBuffer = fs.readFileSync(localScriptPath);
      await session.uploadBuffer(remoteScript, scriptBuffer);
      logLine(`已同步索引脚本 (${(scriptBuffer.length / 1024).toFixed(1)} KB)`);

      // Best-effort detect remote Git HEAD SHA
      let commitSha = "unknown";
      try {
        const shaRes = await session.exec(
          `git -C ${shellQuote(binding.remoteProjectRoot)} rev-parse --short HEAD 2>/dev/null || true`
        );
        const parsedSha = shaRes.stdout.trim().split(/\r?\n/)[0]?.trim();
        if (parsedSha && /^[0-9a-f]{6,40}$/i.test(parsedSha)) {
          commitSha = parsedSha;
        }
      } catch {
        // non-fatal
      }
      job.commitSha = commitSha;

      // 3. Execute remote indexing command (convert compdb + run scip-clang)
      job.state = "indexing";
      job.percent = 35;
      job.currentStep = `远端编译机正在转换 compile_commands.json 并执行 scip-clang (${binding.variant})...`;
      logLine(`目标仓库 ${binding.repoId}@${binding.branch} [${binding.variant}] HEAD=${commitSha}`);

      const nodeBin = node.nodePath || "node";
      const cmdArgs = [
        shellQuote(nodeBin),
        shellQuote(remoteScript),
        "--compdb",
        shellQuote(binding.remoteCompdbPath),
        "--out-compdb",
        shellQuote(remoteCompdbOut),
        "--project-root",
        shellQuote(binding.remoteProjectRoot),
        "--scip-clang",
        shellQuote(node.scipClangPath || "scip-clang"),
        "--output",
        shellQuote(remoteScipOut),
        "--branch",
        shellQuote(binding.branch),
        "--variant",
        shellQuote(binding.variant),
      ];
      const targetTriple = binding.targetTriple || node.defaultTarget;
      if (targetTriple) {
        cmdArgs.push("--target", shellQuote(targetTriple));
      }
      const sysroot = binding.sysroot || node.defaultSysroot;
      if (sysroot) {
        cmdArgs.push("--sysroot", shellQuote(sysroot));
      }
      if (binding.jobs && binding.jobs > 0) {
        cmdArgs.push("--jobs", String(binding.jobs));
      }
      const sample = overrides.sample ?? binding.sample;
      if (sample && sample > 0) {
        cmdArgs.push("--sample", String(sample));
      }
      for (const extra of binding.extraArgs ?? []) {
        cmdArgs.push("--extra-arg", shellQuote(extra));
      }

      const fullCmd = cmdArgs.join(" ");
      logLine(`执行命令: ${fullCmd}`);

      const execRes = await session.exec(fullCmd, (line, stream) => {
        if (rawDiagLines.length < 4000) rawDiagLines.push(line);
        if (line.includes("[1/3]")) {
          job.percent = 45;
          job.currentStep = "阶段 1/3：转换 compile_commands.json 并探测交叉编译器...";
        } else if (line.includes("[2/3]")) {
          job.percent = 60;
          job.currentStep = `阶段 2/3：正在执行 scip-clang 生成 ${binding.variant} 索引...`;
        } else if (line.includes("[3/3]")) {
          job.percent = 76;
          job.currentStep = "阶段 3/3：远端索引文件已生成，准备回传...";
        }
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

  private emitProgress(job: RemoteScipJob): void {
    this.emit("scip_job_progress", { ...job, logs: [...job.logs] });
  }
}
