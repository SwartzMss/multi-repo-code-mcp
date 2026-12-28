import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { resolveSafeRepoPath } from "./fsGuard.js";

const execFileAsync = promisify(execFile);

export interface GitCommitSummary {
  sha: string;
  author: string;
  date: string;
  subject: string;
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
    const { normalizedRelPath } = resolveSafeRepoPath(repoRoot, relPath);
    if (normalizedRelPath) {
      args.push("--", normalizedRelPath);
    }
  }

  const { stdout } = await execFileAsync("git", args, { maxBuffer: 2 * 1024 * 1024 });
  if (!stdout.trim()) return [];

  return stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => {
      const [sha, author, date, subject] = line.split("\x1f");
      return { sha, author, date, subject };
    });
}
