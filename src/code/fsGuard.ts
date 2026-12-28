import fs from "node:fs";
import path from "node:path";

/** Directories hidden from repo tree & local search by default (Java/C++ build artifacts & vendored deps) */
export const NOISE_DIRS = new Set([
  ".git",
  ".idea",
  ".vscode",
  ".gradle",
  ".mvn",
  "target",
  "build",
  "cmake-build-debug",
  "cmake-build-release",
  "out",
  "dist",
  "node_modules",
  "third_party",
  "3rdparty",
  "vendor",
  "__pycache__",
]);

const SENSITIVE_BASENAME_PATTERNS: RegExp[] = [
  /^\.env(\..+)?$/i,
  /\.pem$/i,
  /\.key$/i,
  /\.p12$/i,
  /\.pfx$/i,
  /\.jks$/i,
  /\.keystore$/i,
  /^id_(rsa|ed25519|ecdsa|dsa)(\.pub)?$/i,
  /secret/i,
  /credentials?\.json$/i,
  /\.npmrc$/i,
  /\.netrc$/i,
];

export class PathSecurityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PathSecurityError";
  }
}

export function isSensitivePath(relPath: string): boolean {
  const normalized = relPath.replace(/\\/g, "/");
  const segments = normalized.split("/").filter(Boolean);
  if (segments.includes(".git")) return true;
  const base = segments[segments.length - 1] ?? "";
  return SENSITIVE_BASENAME_PATTERNS.some((re) => re.test(base));
}

/**
 * Safely resolves a user-supplied relative path within a repository root.
 * Blocks path traversal (".."), absolute paths outside root, symlink escapes, and sensitive files.
 */
export function resolveSafeRepoPath(repoRoot: string, relPath: string): {
  absPath: string;
  normalizedRelPath: string;
} {
  const rootResolved = path.resolve(repoRoot);
  const cleaned = relPath.replace(/^\/+/, "");
  const target = path.resolve(rootResolved, cleaned);

  const relative = path.relative(rootResolved, target);
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new PathSecurityError("Invalid path: escapes repository boundary");
  }

  const normalizedRelPath = relative.replace(/\\/g, "/");
  if (normalizedRelPath && isSensitivePath(normalizedRelPath)) {
    throw new PathSecurityError(`Access blocked for sensitive file: ${normalizedRelPath}`);
  }

  // Also check realpath if the file already exists to prevent symlink escape
  if (fs.existsSync(target) && fs.existsSync(rootResolved)) {
    const realRoot = fs.realpathSync(rootResolved);
    const realTarget = fs.realpathSync(target);
    const realRel = path.relative(realRoot, realTarget);
    if (realRel.startsWith("..") || path.isAbsolute(realRel)) {
      throw new PathSecurityError("Invalid path: symlink escapes repository boundary");
    }
  }

  return { absPath: target, normalizedRelPath };
}

export function formatCitation(
  repoId: string,
  commitSha: string,
  relPath: string,
  startLine?: number,
  endLine?: number,
  branch?: string
): string {
  const cleanPath = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  const hasSha = Boolean(commitSha && commitSha !== "unknown");
  const ref = branch
    ? hasSha
      ? `${repoId}@${branch}(${commitSha})`
      : `${repoId}@${branch}`
    : hasSha
      ? `${repoId}@${commitSha}`
      : repoId;
  if (startLine === undefined) return `${ref}:${cleanPath}`;
  if (endLine === undefined || endLine === startLine) {
    return `${ref}:${cleanPath}#L${startLine}`;
  }
  return `${ref}:${cleanPath}#L${startLine}-L${endLine}`;
}

export interface ReadFileSliceResult {
  repo: string;
  branch?: string;
  path: string;
  commitSha: string;
  startLine: number;
  endLine: number;
  totalLines: number;
  truncated: boolean;
  citation: string;
  content: string;
}

const MAX_READ_FILE_BYTES = 5 * 1024 * 1024;

export function sliceTextLines(
  repoId: string,
  commitSha: string,
  normalizedRelPath: string,
  raw: string,
  startLine = 1,
  endLine?: number,
  maxLines = 300,
  branch?: string
): ReadFileSliceResult {
  if (raw.includes("\0")) {
    throw new Error(`Binary file cannot be read as text: ${normalizedRelPath}`);
  }
  const lines = raw.split(/\r?\n/);
  const totalLines = lines.length;

  const safeStart = Math.max(1, Math.min(startLine, totalLines || 1));
  const rawEnd = endLine ?? safeStart + maxLines - 1;
  const requestedEnd = Math.max(safeStart, rawEnd);
  const cappedEnd = Math.min(totalLines, requestedEnd, safeStart + maxLines - 1);
  const truncated = requestedEnd > cappedEnd || cappedEnd < totalLines;

  const slice = lines.slice(safeStart - 1, cappedEnd);
  const numbered = slice.map((text, idx) => `${safeStart + idx}: ${text}`).join("\n");

  return {
    repo: repoId,
    branch,
    path: normalizedRelPath,
    commitSha,
    startLine: safeStart,
    endLine: cappedEnd,
    totalLines,
    truncated,
    citation: formatCitation(repoId, commitSha, normalizedRelPath, safeStart, cappedEnd, branch),
    content: numbered,
  };
}

export function readFileSlice(
  repoId: string,
  repoRoot: string,
  commitSha: string,
  relPath: string,
  startLine = 1,
  endLine?: number,
  maxLines = 300,
  branch?: string
): ReadFileSliceResult {
  const { absPath, normalizedRelPath } = resolveSafeRepoPath(repoRoot, relPath);
  if (!fs.existsSync(absPath)) {
    throw new Error(`File not found: ${normalizedRelPath}`);
  }
  const stat = fs.statSync(absPath);
  if (!stat.isFile()) {
    throw new Error(`File not found: ${normalizedRelPath}`);
  }
  if (stat.size > MAX_READ_FILE_BYTES) {
    throw new Error(`File exceeds ${MAX_READ_FILE_BYTES} bytes safety limit: ${normalizedRelPath}`);
  }

  const raw = fs.readFileSync(absPath, "utf8");
  return sliceTextLines(repoId, commitSha, normalizedRelPath, raw, startLine, endLine, maxLines, branch);
}

export async function readSafeRepoFileTextAsync(
  repoRoot: string,
  relPath: string
): Promise<{ normalizedRelPath: string; raw: string }> {
  const { absPath, normalizedRelPath } = resolveSafeRepoPath(repoRoot, relPath);
  let stat: fs.Stats;
  try {
    stat = await fs.promises.stat(absPath);
  } catch {
    throw new Error(`File not found: ${normalizedRelPath}`);
  }
  if (!stat.isFile()) {
    throw new Error(`File not found: ${normalizedRelPath}`);
  }
  if (stat.size > MAX_READ_FILE_BYTES) {
    throw new Error(`File exceeds ${MAX_READ_FILE_BYTES} bytes safety limit: ${normalizedRelPath}`);
  }
  const raw = await fs.promises.readFile(absPath, "utf8");
  return { normalizedRelPath, raw };
}

export interface TreeNode {
  name: string;
  type: "dir" | "file";
  path: string;
  children?: TreeNode[];
}

/**
 * Builds a compact directory tree:
 * - Filters out Java/C++ build & vendor noise directories and sensitive files
 * - Compacts single-child directory chains (e.g. src/main/java/com/acme/order) to save tokens
 */
export function buildCompactRepoTree(
  repoRoot: string,
  subdir = "",
  maxDepth = 4,
  maxEntries = 200
): string[] {
  const { absPath } = resolveSafeRepoPath(repoRoot, subdir);
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isDirectory()) {
    throw new Error(`Directory not found: ${subdir || "."}`);
  }

  let count = 0;
  const lines: string[] = [];

  function listVisible(dir: string): fs.Dirent[] {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => {
        if (entry.isDirectory()) return !NOISE_DIRS.has(entry.name);
        return !isSensitivePath(entry.name);
      })
      .sort((a, b) => {
        if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
        return a.name.localeCompare(b.name);
      });
  }

  function compactSingleDir(dir: string, label: string): { dir: string; label: string } {
    let curDir = dir;
    let curLabel = label;
    while (true) {
      const entries = listVisible(curDir);
      if (entries.length === 1 && entries[0].isDirectory()) {
        curDir = path.join(curDir, entries[0].name);
        curLabel = `${curLabel}/${entries[0].name}`;
      } else {
        break;
      }
    }
    return { dir: curDir, label: curLabel };
  }

  function walk(dir: string, depth: number, indent: string): void {
    if (depth > maxDepth || count >= maxEntries) return;
    const entries = listVisible(dir);

    for (const entry of entries) {
      if (count >= maxEntries) {
        lines.push(`${indent}... (truncated at ${maxEntries} entries)`);
        return;
      }
      if (entry.isDirectory()) {
        const compacted = compactSingleDir(path.join(dir, entry.name), entry.name);
        lines.push(`${indent}${compacted.label}/`);
        count += 1;
        if (depth < maxDepth) {
          walk(compacted.dir, depth + 1, `${indent}  `);
        }
      } else {
        lines.push(`${indent}${entry.name}`);
        count += 1;
      }
    }
  }

  walk(absPath, 1, "");
  return lines;
}

const CPP_HEADER_EXTS = new Set([".h", ".hpp", ".hh", ".hxx"]);
const CPP_SOURCE_EXTS = new Set([".cpp", ".cc", ".cxx", ".c"]);

/**
 * Given a C/C++ header or source file, searches the same directory and common
 * include/src sibling folders for its paired counterpart (.h <-> .cpp).
 */
export function findCppPairedFile(repoRoot: string, relPath: string): string | undefined {
  const ext = path.extname(relPath).toLowerCase();
  const targetExts = CPP_HEADER_EXTS.has(ext)
    ? [...CPP_SOURCE_EXTS]
    : CPP_SOURCE_EXTS.has(ext)
      ? [...CPP_HEADER_EXTS]
      : [];

  if (targetExts.length === 0) return undefined;

  const baseName = path.basename(relPath, ext);
  const dirName = path.dirname(relPath).replace(/\\/g, "/");

  const candidateDirs = new Set<string>([dirName]);
  if (dirName.startsWith("include/") || dirName === "include") {
    candidateDirs.add(dirName.replace(/^include\b/, "src"));
  }
  if (dirName.startsWith("src/") || dirName === "src") {
    candidateDirs.add(dirName.replace(/^src\b/, "include"));
  }

  for (const dir of candidateDirs) {
    for (const targetExt of targetExts) {
      const candidateRel = dir === "." ? `${baseName}${targetExt}` : `${dir}/${baseName}${targetExt}`;
      try {
        const { absPath, normalizedRelPath } = resolveSafeRepoPath(repoRoot, candidateRel);
        if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
          return normalizedRelPath;
        }
      } catch {
        // ignore invalid paths
      }
    }
  }

  return undefined;
}
