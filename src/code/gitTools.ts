import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { isSensitivePath, PathSecurityError } from "./fsGuard.js";
import { resolveGitRefAsync, sanitizeGitRelPath } from "./gitObjects.js";

const execFileAsync = promisify(execFile);
const GIT_TOOL_TIMEOUT_MS = 20_000;

export interface GitCommitSummary {
  sha: string;
  author: string;
  date: string;
  subject: string;
}

export interface GitBlameLine {
  line: number;
  sha: string;
  author: string;
  date: string;
  summary: string;
  code: string;
}

export interface GitDiffFileStat {
  path: string;
  additions: number;
  deletions: number;
}

export interface GitDiffResult {
  baseRef: string;
  headRef: string;
  filesChanged: GitDiffFileStat[];
  totalFiles: number;
  truncated: boolean;
  diff: string;
}

/**
 * Validates a git revision specifier (branch name, commit SHA, or relative rev like HEAD~3 / main^1)
 * while strictly blocking option injection, range operators (`..`), and control/glob characters.
 */
export function assertSafeGitRev(rawRev: string): string {
  const clean = rawRev.trim();
  if (
    !clean ||
    clean.length > 160 ||
    clean.startsWith("-") ||
    clean.includes("..") ||
    clean.includes("@{") ||
    !/^[A-Za-z0-9._/@~^-]+$/.test(clean)
  ) {
    throw new PathSecurityError(`Invalid git revision: ${rawRev}`);
  }
  return clean;
}

async function resolveFlexibleRev(repoRoot: string, rawRev: string): Promise<string> {
  const clean = assertSafeGitRev(rawRev);
  if (/[~^]/.test(clean) || clean === "HEAD") {
    return clean;
  }
  try {
    const resolved = await resolveGitRefAsync(repoRoot, clean);
    return resolved.ref;
  } catch {
    return clean;
  }
}

export async function getGitLog(
  repoRoot: string,
  relPath?: string,
  limit = 15,
  ref?: string
): Promise<GitCommitSummary[]> {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    return [];
  }

  const safeLimit = Math.min(Math.max(limit, 1), 50);
  const args = [
    "-C",
    repoRoot,
    "log",
    ...(ref ? [ref] : []),
    `-n`,
    String(safeLimit),
    "--pretty=format:%h%x1f%an%x1f%aI%x1f%s",
  ];

  if (relPath) {
    const normalizedRelPath = sanitizeGitRelPath(relPath);
    if (normalizedRelPath) {
      args.push("--", normalizedRelPath);
    }
  }

  const { stdout } = await execFileAsync("git", args, {
    maxBuffer: 2 * 1024 * 1024,
    timeout: GIT_TOOL_TIMEOUT_MS,
  });
  if (!stdout.trim()) return [];

  return stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [sha, author, date, subject] = line.split("\x1f");
      return { sha, author, date, subject };
    });
}

/**
 * Runs `git blame --line-porcelain` on a line-bounded slice of a file at any branch or commit ref.
 * Enforces path traversal & sensitive file guards and caps returned lines to 200 per call.
 */
export async function getGitBlame(
  repoRoot: string,
  relPath: string,
  options: { ref?: string; startLine?: number; endLine?: number } = {}
): Promise<{ path: string; startLine: number; endLine: number; lines: GitBlameLine[] }> {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    throw new Error("Repository has no .git history available for git_blame");
  }

  const safePath = sanitizeGitRelPath(relPath);
  if (!safePath) {
    throw new Error("File path is required for git_blame");
  }

  const start = Math.max(1, Math.floor(options.startLine ?? 1));
  const requestedEnd = options.endLine ? Math.floor(options.endLine) : start + 79;
  const end = Math.max(start, Math.min(requestedEnd, start + 199));

  const args = ["-C", repoRoot, "blame", "--line-porcelain", `-L`, `${start},${end}`];
  if (options.ref) {
    const resolvedRef = await resolveFlexibleRev(repoRoot, options.ref);
    args.push(resolvedRef);
  }
  args.push("--", safePath);

  const { stdout } = await execFileAsync("git", args, {
    maxBuffer: 4 * 1024 * 1024,
    timeout: GIT_TOOL_TIMEOUT_MS,
  });

  const commitMeta = new Map<string, { author: string; date: string; summary: string }>();
  const results: GitBlameLine[] = [];
  const rawLines = stdout.split(/\r?\n/);

  let curSha = "";
  let curFinalLine = start;
  let curAuthor = "";
  let curTimeSec = 0;
  let curSummary = "";

  for (let i = 0; i < rawLines.length; i++) {
    const row = rawLines[i];
    if (!row) continue;

    // Header line: <40-char-sha> <orig-line> <final-line> [<num-lines>]
    const hdr = /^([0-9a-f]{40})\s+\d+\s+(\d+)/.exec(row);
    if (hdr) {
      curSha = hdr[1];
      curFinalLine = Number(hdr[2]);
      const cached = commitMeta.get(curSha);
      curAuthor = cached?.author ?? "";
      curTimeSec = 0;
      curSummary = cached?.summary ?? "";
      continue;
    }

    if (row.startsWith("author ")) {
      curAuthor = row.slice("author ".length).trim();
    } else if (row.startsWith("author-time ")) {
      curTimeSec = Number(row.slice("author-time ".length).trim()) || 0;
    } else if (row.startsWith("summary ")) {
      curSummary = row.slice("summary ".length).trim();
    } else if (row.startsWith("\t")) {
      const code = row.slice(1);
      const cached = commitMeta.get(curSha);
      const date =
        curTimeSec > 0
          ? new Date(curTimeSec * 1000).toISOString()
          : cached?.date ?? "";
      const meta = {
        author: curAuthor || cached?.author || "unknown",
        date,
        summary: curSummary || cached?.summary || "",
      };
      commitMeta.set(curSha, meta);
      results.push({
        line: curFinalLine,
        sha: curSha.slice(0, 8),
        author: meta.author,
        date: meta.date,
        summary: meta.summary,
        code,
      });
    }
  }

  return {
    path: safePath,
    startLine: results[0]?.line ?? start,
    endLine: results[results.length - 1]?.line ?? end,
    lines: results,
  };
}

/**
 * Removes any diff hunks belonging to sensitive files (.env, keys, secrets) before returning to Agent.
 */
function filterSensitiveDiffSections(rawPatch: string): string {
  if (!rawPatch) return "";
  const sections = rawPatch.split(/(?=^diff --git )/m);
  const kept: string[] = [];
  for (const sec of sections) {
    if (!sec.trim()) continue;
    const match = /^diff --git a\/(.+?) b\/(.+)$/m.exec(sec);
    if (match) {
      const pathA = match[1].trim();
      const pathB = match[2].trim();
      if (isSensitivePath(pathA) || isSensitivePath(pathB)) {
        kept.push(`diff --git a/${pathA} b/${pathB}\n[redacted: sensitive file blocked by policy]\n`);
        continue;
      }
    }
    kept.push(sec);
  }
  return kept.join("");
}

/**
 * Compares two branches/commits (`baseRef..headRef`) or inspects the latest commit diff on `headRef`.
 * Gracefully falls back to `git show` on shallow depth-1 clones where `headRef~1` does not exist.
 */
export async function getGitDiff(
  repoRoot: string,
  options: {
    baseRef?: string;
    headRef?: string;
    relPath?: string;
    maxLines?: number;
  } = {}
): Promise<GitDiffResult> {
  if (!fs.existsSync(path.join(repoRoot, ".git"))) {
    throw new Error("Repository has no .git history available for git_diff");
  }

  const safePath = options.relPath ? sanitizeGitRelPath(options.relPath) : undefined;
  const maxLines = Math.max(20, Math.min(Math.floor(options.maxLines ?? 300), 800));
  const headLabel = options.headRef?.trim() || "HEAD";
  const resolvedHead = await resolveFlexibleRev(repoRoot, headLabel);

  let resolvedBase: string | undefined;
  let baseLabel = options.baseRef?.trim() || "";
  if (baseLabel) {
    resolvedBase = await resolveFlexibleRev(repoRoot, baseLabel);
  } else {
    // Check if parent commit `${resolvedHead}~1` exists (fails on initial commit or depth-1 shallow repo)
    try {
      await execFileAsync("git", ["-C", repoRoot, "rev-parse", "--verify", `${resolvedHead}~1`], {
        timeout: 5_000,
      });
      resolvedBase = `${resolvedHead}~1`;
      baseLabel = `${headLabel}~1`;
    } catch {
      resolvedBase = undefined;
      baseLabel = "(root/shallow)";
    }
  }

  const pathArgs = safePath ? ["--", safePath] : [];
  let numstatStdout = "";
  let patchStdout = "";

  if (resolvedBase) {
    const [statRes, patchRes] = await Promise.all([
      execFileAsync(
        "git",
        ["-C", repoRoot, "diff", "--numstat", resolvedBase, resolvedHead, ...pathArgs],
        { maxBuffer: 4 * 1024 * 1024, timeout: GIT_TOOL_TIMEOUT_MS }
      ),
      execFileAsync(
        "git",
        ["-C", repoRoot, "diff", "--unified=3", resolvedBase, resolvedHead, ...pathArgs],
        { maxBuffer: 8 * 1024 * 1024, timeout: GIT_TOOL_TIMEOUT_MS }
      ),
    ]);
    numstatStdout = statRes.stdout;
    patchStdout = patchRes.stdout;
  } else {
    const [statRes, patchRes] = await Promise.all([
      execFileAsync(
        "git",
        ["-C", repoRoot, "show", "--format=", "--numstat", resolvedHead, ...pathArgs],
        { maxBuffer: 4 * 1024 * 1024, timeout: GIT_TOOL_TIMEOUT_MS }
      ),
      execFileAsync(
        "git",
        ["-C", repoRoot, "show", "--format=", "--unified=3", resolvedHead, ...pathArgs],
        { maxBuffer: 8 * 1024 * 1024, timeout: GIT_TOOL_TIMEOUT_MS }
      ),
    ]);
    numstatStdout = statRes.stdout;
    patchStdout = patchRes.stdout;
  }

  const filesChanged: GitDiffFileStat[] = [];
  for (const row of numstatStdout.split(/\r?\n/)) {
    if (!row.trim()) continue;
    const [addRaw, delRaw, filePath] = row.split("\t");
    if (!filePath || isSensitivePath(filePath)) continue;
    filesChanged.push({
      path: filePath.trim(),
      additions: addRaw === "-" ? 0 : Number(addRaw) || 0,
      deletions: delRaw === "-" ? 0 : Number(delRaw) || 0,
    });
  }

  const sanitizedPatch = filterSensitiveDiffSections(patchStdout);
  const patchLines = sanitizedPatch ? sanitizedPatch.split(/\r?\n/) : [];
  const truncated = patchLines.length > maxLines;
  const diff = truncated
    ? `${patchLines.slice(0, maxLines).join("\n")}\n... (truncated at ${maxLines} lines; pass path or narrower refs to inspect more)`
    : sanitizedPatch;

  return {
    baseRef: baseLabel,
    headRef: headLabel,
    filesChanged: filesChanged.slice(0, 100),
    totalFiles: filesChanged.length,
    truncated,
    diff,
  };
}
