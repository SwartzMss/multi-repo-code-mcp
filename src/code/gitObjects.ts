import { execFile, execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { GitBranchInfo } from "../types.js";
import {
  formatCitation,
  isSensitivePath,
  NOISE_DIRS,
  PathSecurityError,
} from "./fsGuard.js";

const execFileAsync = promisify(execFile);
const GIT_CMD_TIMEOUT_MS = 15_000;

async function safeGitAsync(repoRoot: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, ...args], {
      maxBuffer: 16 * 1024 * 1024,
      timeout: GIT_CMD_TIMEOUT_MS,
    });
    return stdout.trim();
  } catch {
    return undefined;
  }
}

export async function resolveGitRefAsync(
  repoRoot: string,
  branch?: string
): Promise<{ ref: string; sha: string; branchName: string }> {
  if (!hasGitRepo(repoRoot)) {
    return { ref: "HEAD", sha: "local", branchName: branch || "local" };
  }

  if (!branch) {
    const [sha, headBranch] = await Promise.all([
      safeGitAsync(repoRoot, ["rev-parse", "--short", "HEAD"]),
      safeGitAsync(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]),
    ]);
    return { ref: "HEAD", sha: sha || "unknown", branchName: headBranch || "HEAD" };
  }

  const clean = assertValidRefName(branch);
  const candidates = [`refs/remotes/origin/${clean}`, `refs/heads/${clean}`, clean];
  for (const candidate of candidates) {
    const sha = await safeGitAsync(repoRoot, ["rev-parse", "--short", `${candidate}^{commit}`]);
    if (sha) {
      return { ref: candidate, sha, branchName: clean };
    }
  }

  throw new Error(`Branch or ref not found: ${clean}`);
}

export async function listGitBranchesAsync(
  repoRoot: string,
  defaultBranch = "main"
): Promise<GitBranchInfo[]> {
  if (!hasGitRepo(repoRoot)) {
    return [
      {
        name: defaultBranch,
        sha: "local",
        date: new Date().toISOString(),
        subject: "Local directory (non-git)",
        isDefault: true,
      },
    ];
  }

  const raw = await safeGitAsync(repoRoot, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname)%09%(objectname:short)%09%(committerdate:iso-strict)%09%(subject)",
    "refs/heads",
    "refs/remotes/origin",
  ]);
  if (!raw) return [];
  return parseGitBranchRows(raw, defaultBranch);
}

export async function resolveTrackedBranchesAsync(
  repoRoot: string,
  defaultBranch = "main",
  trackedPatterns?: string[]
): Promise<GitBranchInfo[]> {
  const allBranches = await listGitBranchesAsync(repoRoot, defaultBranch);
  return filterTrackedBranchInfos(allBranches, defaultBranch, trackedPatterns);
}

export async function readGitFileAtRefAsync(
  repoRoot: string,
  ref: string,
  relPath: string
): Promise<string> {
  const safePath = sanitizeGitRelPath(relPath);
  if (!safePath) throw new Error("File path is required");

  try {
    const { stdout } = await execFileAsync("git", ["-C", repoRoot, "show", `${ref}:${safePath}`], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: GIT_CMD_TIMEOUT_MS,
    });
    return stdout;
  } catch {
    throw new Error(`File not found at ${ref}: ${safePath}`);
  }
}

export async function listGitFilesAtRefAsync(
  repoRoot: string,
  ref: string,
  subdir = ""
): Promise<string[]> {
  const safeSubdir = subdir ? sanitizeGitRelPath(subdir) : "";
  const args = ["-C", repoRoot, "ls-tree", "-r", "--name-only", ref];
  if (safeSubdir) args.push("--", safeSubdir);

  const { stdout } = await execFileAsync("git", args, {
    maxBuffer: 16 * 1024 * 1024,
    timeout: GIT_CMD_TIMEOUT_MS,
  });

  return stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((file) => {
      if (!file) return false;
      const segments = file.split("/");
      if (segments.some((seg) => NOISE_DIRS.has(seg))) return false;
      if (isSensitivePath(file)) return false;
      return true;
    });
}

export async function gitFileExistsAtRefAsync(
  repoRoot: string,
  ref: string,
  relPath: string
): Promise<boolean> {
  try {
    const safePath = sanitizeGitRelPath(relPath);
    if (!safePath) return false;
    await execFileAsync("git", ["-C", repoRoot, "cat-file", "-e", `${ref}:${safePath}`], {
      timeout: 5_000,
    });
    return true;
  } catch {
    return false;
  }
}

export async function findCppPairedFileAtRefAsync(
  repoRoot: string,
  ref: string,
  relPath: string
): Promise<string | undefined> {
  const ext = path.extname(relPath).toLowerCase();
  const headerExts = new Set([".h", ".hpp", ".hh", ".hxx"]);
  const sourceExts = new Set([".cpp", ".cc", ".cxx", ".c"]);
  const targetExts = headerExts.has(ext)
    ? [...sourceExts]
    : sourceExts.has(ext)
      ? [...headerExts]
      : [];
  if (targetExts.length === 0) return undefined;

  const baseName = path.basename(relPath, ext);
  const dirName = path.posix.dirname(relPath.replace(/\\/g, "/"));
  const candidateDirs = new Set<string>([dirName]);
  if (dirName.startsWith("include/") || dirName === "include") {
    candidateDirs.add(dirName.replace(/^include\b/, "src"));
  }
  if (dirName.startsWith("src/") || dirName === "src") {
    candidateDirs.add(dirName.replace(/^src\b/, "include"));
  }

  for (const dir of candidateDirs) {
    for (const targetExt of targetExts) {
      const candidate = dir === "." ? `${baseName}${targetExt}` : `${dir}/${baseName}${targetExt}`;
      if (await gitFileExistsAtRefAsync(repoRoot, ref, candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

export async function buildCompactTreeFromGitRefAsync(
  repoRoot: string,
  ref: string,
  subdir = "",
  maxDepth = 4,
  maxEntries = 200
): Promise<string[]> {
  const safeSubdir = subdir ? sanitizeGitRelPath(subdir) : "";
  const files = await listGitFilesAtRefAsync(repoRoot, ref, safeSubdir);
  return formatCompactTreeFromFileList(files, safeSubdir, maxDepth, maxEntries);
}

export function hasGitRepo(repoRoot: string): boolean {
  return fs.existsSync(path.join(repoRoot, ".git"));
}

/**
 * Validates a git branch / ref name to prevent flag injection or malformed refs.
 */
export function assertValidRefName(ref: string): string {
  const clean = ref.trim();
  if (!clean || clean.startsWith("-") || /[\s~^:?*\[\\]|\.\.|@\{/.test(clean)) {
    throw new PathSecurityError(`Invalid branch/ref name: ${ref}`);
  }
  return clean;
}

/**
 * Resolves a requested branch name to an existing git ref inside the repository
 * (preferring local branch, then origin/<branch>, then exact ref/commit SHA).
 */
export function resolveGitRef(repoRoot: string, branch?: string): { ref: string; sha: string; branchName: string } {
  if (!hasGitRepo(repoRoot)) {
    return { ref: "HEAD", sha: "local", branchName: branch || "local" };
  }

  if (!branch) {
    const sha = safeGitSync(repoRoot, ["rev-parse", "--short", "HEAD"]) || "unknown";
    const headBranch =
      safeGitSync(repoRoot, ["rev-parse", "--abbrev-ref", "HEAD"]) || "HEAD";
    return { ref: "HEAD", sha, branchName: headBranch };
  }

  const clean = assertValidRefName(branch);
  // Prefer freshly fetched origin/<branch> over potentially stale local branch refs;
  // local-only repositories (no origin remote) cleanly fall through to refs/heads/<branch>.
  const candidates = [`refs/remotes/origin/${clean}`, `refs/heads/${clean}`, clean];
  for (const candidate of candidates) {
    const sha = safeGitSync(repoRoot, ["rev-parse", "--short", `${candidate}^{commit}`]);
    if (sha) {
      return { ref: candidate, sha, branchName: clean };
    }
  }

  throw new Error(`Branch or ref not found: ${clean}`);
}

function safeGitSync(repoRoot: string, args: string[]): string | undefined {
  try {
    return execFileSync("git", ["-C", repoRoot, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return undefined;
  }
}

function parseGitBranchRows(raw: string, defaultBranch: string): GitBranchInfo[] {
  const byName = new Map<string, GitBranchInfo>();
  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [refname, sha, date, subject] = line.split("\t");
    if (!refname || refname.endsWith("/HEAD")) continue;

    const isRemote = refname.startsWith("refs/remotes/origin/");
    const name = isRemote
      ? refname.slice("refs/remotes/origin/".length)
      : refname.slice("refs/heads/".length);
    if (!name || name === "HEAD") continue;

    if (!byName.has(name)) {
      byName.set(name, {
        name,
        sha: sha || "unknown",
        date: date || "",
        subject: subject || "",
        isDefault: name === defaultBranch,
        isRemoteOnly: isRemote,
      });
    } else if (!isRemote) {
      const existing = byName.get(name)!;
      existing.isRemoteOnly = false;
    }
  }

  return [...byName.values()].sort((a, b) => {
    if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
    return b.date.localeCompare(a.date);
  });
}

function filterTrackedBranchInfos(
  allBranches: GitBranchInfo[],
  defaultBranch = "main",
  trackedPatterns?: string[]
): GitBranchInfo[] {
  if (allBranches.length === 0) return [];

  // Respect user-selected trackedBranches strictly (defaultBranch is NOT forced to be scanned
  // when the user explicitly chooses specific branches to track).
  const cleaned = (trackedPatterns ?? []).map((p) => p.trim()).filter(Boolean);
  const patterns = cleaned.length > 0 ? [...new Set(cleaned)] : [defaultBranch];

  const regexes = patterns.map((pat) => {
    const escaped = pat
      .trim()
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`);
  });

  const matched = allBranches.filter((b) => regexes.some((re) => re.test(b.name)));
  if (matched.length === 0 && cleaned.length === 0) {
    return [allBranches[0]];
  }
  return matched;
}

/**
 * Lists all local and origin/* branches in a git repository (deduplicated by branch name).
 */
export function listGitBranches(repoRoot: string, defaultBranch = "main"): GitBranchInfo[] {
  if (!hasGitRepo(repoRoot)) {
    return [
      {
        name: defaultBranch,
        sha: "local",
        date: new Date().toISOString(),
        subject: "Local directory (non-git)",
        isDefault: true,
      },
    ];
  }

  const raw = safeGitSync(repoRoot, [
    "for-each-ref",
    "--sort=-committerdate",
    "--format=%(refname)%09%(objectname:short)%09%(committerdate:iso-strict)%09%(subject)",
    "refs/heads",
    "refs/remotes/origin",
  ]);
  if (!raw) return [];
  return parseGitBranchRows(raw, defaultBranch);
}

/**
 * Expands configured `trackedBranches` patterns (e.g. ["main", "develop", "release/*"])
 * against the actual branches present in the git repo. Always ensures defaultBranch is included if present.
 */
export function resolveTrackedBranches(
  repoRoot: string,
  defaultBranch = "main",
  trackedPatterns?: string[]
): GitBranchInfo[] {
  const allBranches = listGitBranches(repoRoot, defaultBranch);
  return filterTrackedBranchInfos(allBranches, defaultBranch, trackedPatterns);
}

/**
 * Safely validates a relative file path for git object access (blocks traversal and sensitive files).
 */
export function sanitizeGitRelPath(relPath: string): string {
  const normalized = path.posix.normalize(relPath.replace(/\\/g, "/")).replace(/^\/+/, "");
  if (normalized === ".." || normalized.startsWith("../") || path.isAbsolute(normalized)) {
    throw new PathSecurityError("Invalid path: escapes repository boundary");
  }
  if (normalized && normalized !== "." && isSensitivePath(normalized)) {
    throw new PathSecurityError(`Access blocked for sensitive file: ${normalized}`);
  }
  return normalized === "." ? "" : normalized;
}

export function gitFileExistsAtRef(repoRoot: string, ref: string, relPath: string): boolean {
  try {
    const safePath = sanitizeGitRelPath(relPath);
    if (!safePath) return false;
    execFileSync("git", ["-C", repoRoot, "cat-file", "-e", `${ref}:${safePath}`], {
      stdio: ["ignore", "ignore", "ignore"],
    });
    return true;
  } catch {
    return false;
  }
}

export function findCppPairedFileAtRef(repoRoot: string, ref: string, relPath: string): string | undefined {
  const ext = path.extname(relPath).toLowerCase();
  const headerExts = new Set([".h", ".hpp", ".hh", ".hxx"]);
  const sourceExts = new Set([".cpp", ".cc", ".cxx", ".c"]);
  const targetExts = headerExts.has(ext)
    ? [...sourceExts]
    : sourceExts.has(ext)
      ? [...headerExts]
      : [];
  if (targetExts.length === 0) return undefined;

  const baseName = path.basename(relPath, ext);
  const dirName = path.posix.dirname(relPath.replace(/\\/g, "/"));
  const candidateDirs = new Set<string>([dirName]);
  if (dirName.startsWith("include/") || dirName === "include") {
    candidateDirs.add(dirName.replace(/^include\b/, "src"));
  }
  if (dirName.startsWith("src/") || dirName === "src") {
    candidateDirs.add(dirName.replace(/^src\b/, "include"));
  }

  for (const dir of candidateDirs) {
    for (const targetExt of targetExts) {
      const candidate = dir === "." ? `${baseName}${targetExt}` : `${dir}/${baseName}${targetExt}`;
      if (gitFileExistsAtRef(repoRoot, ref, candidate)) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * Reads a file's raw UTF-8 text from any git branch without checking out a working copy.
 */
export function readGitFileAtRef(repoRoot: string, ref: string, relPath: string): string {
  const safePath = sanitizeGitRelPath(relPath);
  if (!safePath) throw new Error("File path is required");

  try {
    return execFileSync("git", ["-C", repoRoot, "show", `${ref}:${safePath}`], {
      encoding: "utf8",
      maxBuffer: 8 * 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch {
    throw new Error(`File not found at ${ref}: ${safePath}`);
  }
}

/**
 * Lists all non-noise, non-sensitive file paths at a given git ref.
 */
export function listGitFilesAtRef(repoRoot: string, ref: string, subdir = ""): string[] {
  const safeSubdir = subdir ? sanitizeGitRelPath(subdir) : "";
  const args = ["-C", repoRoot, "ls-tree", "-r", "--name-only", ref];
  if (safeSubdir) args.push("--", safeSubdir);

  const stdout = execFileSync("git", args, {
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });

  return stdout
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter((file) => {
      if (!file) return false;
      const segments = file.split("/");
      if (segments.some((seg) => NOISE_DIRS.has(seg))) return false;
      if (isSensitivePath(file)) return false;
      return true;
    });
}

function formatCompactTreeFromFileList(
  files: string[],
  safeSubdir: string,
  maxDepth: number,
  maxEntries: number
): string[] {
  interface Node {
    dirs: Map<string, Node>;
    files: string[];
  }
  const root: Node = { dirs: new Map(), files: [] };
  const prefix = safeSubdir ? `${safeSubdir.replace(/\/+$/, "")}/` : "";

  for (const full of files) {
    const rel = prefix && full.startsWith(prefix) ? full.slice(prefix.length) : full;
    const parts = rel.split("/").filter(Boolean);
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const part = parts[i];
      if (!cur.dirs.has(part)) cur.dirs.set(part, { dirs: new Map(), files: [] });
      cur = cur.dirs.get(part)!;
    }
    if (parts.length > 0) cur.files.push(parts[parts.length - 1]);
  }

  const lines: string[] = [];
  let count = 0;

  function compactDir(name: string, node: Node): { label: string; node: Node } {
    let curLabel = name;
    let curNode = node;
    while (curNode.files.length === 0 && curNode.dirs.size === 1) {
      const [[childName, childNode]] = curNode.dirs.entries();
      curLabel = `${curLabel}/${childName}`;
      curNode = childNode;
    }
    return { label: curLabel, node: curNode };
  }

  function walk(node: Node, depth: number, indent: string): void {
    if (depth > maxDepth || count >= maxEntries) return;
    const sortedDirs = [...node.dirs.entries()].sort(([a], [b]) => a.localeCompare(b));
    const sortedFiles = [...node.files].sort((a, b) => a.localeCompare(b));

    for (const [dirName, child] of sortedDirs) {
      if (count >= maxEntries) {
        lines.push(`${indent}... (truncated at ${maxEntries} entries)`);
        return;
      }
      const compacted = compactDir(dirName, child);
      lines.push(`${indent}${compacted.label}/`);
      count += 1;
      if (depth < maxDepth) {
        walk(compacted.node, depth + 1, `${indent}  `);
      }
    }

    for (const file of sortedFiles) {
      if (count >= maxEntries) {
        lines.push(`${indent}... (truncated at ${maxEntries} entries)`);
        return;
      }
      lines.push(`${indent}${file}`);
      count += 1;
    }
  }

  walk(root, 1, "");
  return lines;
}

/**
 * Builds a compact directory tree directly from a git ref (same Java package compaction as fs tree).
 */
export function buildCompactTreeFromGitRef(
  repoRoot: string,
  ref: string,
  subdir = "",
  maxDepth = 4,
  maxEntries = 200
): string[] {
  const safeSubdir = subdir ? sanitizeGitRelPath(subdir) : "";
  const files = listGitFilesAtRef(repoRoot, ref, safeSubdir);
  return formatCompactTreeFromFileList(files, safeSubdir, maxDepth, maxEntries);
}

/**
 * Searches code directly on a specific git branch using `git grep` without modifying the working tree.
 */
export async function searchGitRefWithGrep(
  repoId: string,
  repoRoot: string,
  branch: string,
  query: string,
  options: { fileGlob?: string; isRegex?: boolean; maxResults?: number }
): Promise<
  Array<{
    repo: string;
    branch: string;
    commitSha: string;
    path: string;
    line: number;
    preview: string;
    citation: string;
  }>
> {
  const resolved = await resolveGitRefAsync(repoRoot, branch);
  const limit = Math.min(Math.max(options.maxResults ?? 30, 1), 100);
  const args = ["-C", repoRoot, "grep", "-n", "--no-color", options.isRegex ? "-E" : "-F", "-e", query, resolved.ref];
  if (options.fileGlob) {
    const cleanGlob = options.fileGlob.trim();
    if (cleanGlob.startsWith("-") || cleanGlob.startsWith(":(")) {
      throw new PathSecurityError(`Invalid fileGlob: ${options.fileGlob}`);
    }
    args.push("--", cleanGlob);
  }

  let stdout = "";
  try {
    const res = await execFileAsync("git", args, { maxBuffer: 4 * 1024 * 1024, timeout: 15_000 });
    stdout = res.stdout;
  } catch (err: unknown) {
    const code = (err as { code?: number }).code;
    if (code === 1) return [];
    throw err;
  }

  const hits: Array<{
    repo: string;
    branch: string;
    commitSha: string;
    path: string;
    line: number;
    preview: string;
    citation: string;
  }> = [];

  const prefix = `${resolved.ref}:`;
  for (const rawLine of stdout.split(/\r?\n/)) {
    if (!rawLine || hits.length >= limit) continue;
    const withoutRef = rawLine.startsWith(prefix) ? rawLine.slice(prefix.length) : rawLine;
    const firstColon = withoutRef.indexOf(":");
    if (firstColon <= 0) continue;
    const rest = withoutRef.slice(firstColon + 1);
    const secondColon = rest.indexOf(":");
    if (secondColon <= 0) continue;

    const relPath = withoutRef.slice(0, firstColon).replace(/\\/g, "/");
    if (relPath.split("/").some((s) => NOISE_DIRS.has(s)) || isSensitivePath(relPath)) continue;

    const lineNum = Number(rest.slice(0, secondColon));
    const preview = rest.slice(secondColon + 1).trimEnd().slice(0, 300);
    if (!Number.isFinite(lineNum)) continue;

    hits.push({
      repo: repoId,
      branch: resolved.branchName,
      commitSha: resolved.sha,
      path: relPath,
      line: lineNum,
      preview,
      citation: formatCitation(repoId, resolved.sha, relPath, lineNum, undefined, resolved.branchName),
    });
  }

  return hits;
}
