import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { RemoteBuildNode } from "../types.js";
import { shellQuote, type RemoteSshSession } from "./sshTransport.js";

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

export function resolveDefaultToolsBinDir(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidate = path.resolve(here, "..", "..", "tools", "bin");
  if (fs.existsSync(candidate)) return candidate;
  return path.resolve(process.cwd(), "tools", "bin");
}

export function isTarGzBundle(fileName: string): boolean {
  const lower = fileName.toLowerCase();
  return lower.endsWith(".tar.gz") || lower.endsWith(".tgz");
}

export function stripTarGzExt(fileName: string): string {
  return fileName.replace(/\.(?:tar\.gz|tgz)$/i, "");
}

export function inferBinaryHint(fileName: string): string {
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

export function listLocalScipBinariesInDir(toolsBinDir: string): LocalScipBinaryInfo[] {
  if (!fs.existsSync(toolsBinDir)) return [];
  const results: LocalScipBinaryInfo[] = [];
  for (const entry of fs.readdirSync(toolsBinDir, { withFileTypes: true })) {
    if (!entry.isFile()) continue;
    if (entry.name.startsWith(".")) continue;
    if (/\.(md|txt|json|log|sha256|sig|part)$/i.test(entry.name)) continue;
    const fullPath = path.join(toolsBinDir, entry.name);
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
    const aScore = a.isBundle && a.name.startsWith("scip-clang") ? 0 : a.name.startsWith("scip-clang") ? 1 : 2;
    const bScore = b.isBundle && b.name.startsWith("scip-clang") ? 0 : b.name.startsWith("scip-clang") ? 1 : 2;
    return aScore - bScore || a.name.localeCompare(b.name);
  });
}

/**
 * Streams a local scip-clang `.tar.gz` directory bundle or standalone binary from `toolsBinDir`
 * over an already-open SSH/SFTP session, unpacks/installs it cleanly, verifies `--version`,
 * and invokes `onResolvedPath` when executable.
 */
export async function deployBinaryToRemoteSession(opts: {
  session: RemoteSshSession;
  node: RemoteBuildNode;
  toolsBinDir: string;
  workDir: string;
  binaryName: string;
  remoteTargetPath?: string;
  onLog?: (msg: string) => void;
  onResolvedPath?: (resolvedPath: string) => void;
}): Promise<DeployScipBinaryResult> {
  const { session, node, toolsBinDir, workDir, remoteTargetPath, onLog, onResolvedPath } = opts;
  const cleanName = opts.binaryName.trim();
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

  const localPath = path.resolve(toolsBinDir, cleanName);
  const relCheck = path.relative(toolsBinDir, localPath);
  if (relCheck.startsWith("..") || path.isAbsolute(relCheck) || !fs.existsSync(localPath)) {
    throw new Error(`本地 tools/bin 目录下未找到文件: ${cleanName}`);
  }
  const stat = fs.statSync(localPath);
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`无效的分发文件: ${cleanName}`);
  }

  // Branch A: .tar.gz / .tgz directory bundle (preserves Clang builtin headers & run-scip-clang)
  if (isTarGzBundle(cleanName)) {
    const bundleFolder = stripTarGzExt(cleanName);
    let installRoot = `${workDir}/tools`;
    const trimmedTarget = (remoteTargetPath ?? "").trim().replace(/\/+$/, "");
    if (trimmedTarget) {
      if (trimmedTarget.includes("\0") || /[\r\n]/.test(trimmedTarget)) {
        throw new Error("远端目标路径格式无效");
      }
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

    onLog?.(
      `正在创建远端安装目录 ${installRoot} 并流式上传 ${cleanName} (${(stat.size / (1024 * 1024)).toFixed(1)} MB)...`
    );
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

    const entryLine = extractRes.stdout.split(/\r?\n/).find((l) => l.startsWith("ENTRY:"));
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
      onResolvedPath?.(resolvedEntry);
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
    onResolvedPath?.(targetPath);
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
