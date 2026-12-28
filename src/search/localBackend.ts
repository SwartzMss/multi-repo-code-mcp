import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { formatCitation, isSensitivePath, NOISE_DIRS } from "../code/fsGuard.js";
import { hasGitRepo, searchGitRefWithGrep } from "../code/gitObjects.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { SearchHit } from "../types.js";
import type { SearchBackend, SearchOptions } from "./zoektBackend.js";

const execFileAsync = promisify(execFile);
const MAX_REGEX_LENGTH = 500;
const RG_TIMEOUT_MS = 15_000;

function compileSafeRegex(pattern: string): RegExp {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`Regex query exceeds max length of ${MAX_REGEX_LENGTH} characters`);
  }
  return new RegExp(pattern);
}

/**
 * Local scoped search backend (ripgrep if available, pure Node.js walk fallback).
 * Strictly iterates ONLY over authorized repo directories.
 */
export class LocalSearchBackend implements SearchBackend {
  readonly name = "local";
  private readonly registry: RepoRegistry;
  private rgAvailable: boolean | undefined;

  constructor(registry: RepoRegistry) {
    this.registry = registry;
  }

  async search(options: SearchOptions): Promise<SearchHit[]> {
    if (options.isRegex) {
      compileSafeRegex(options.query);
    }
    const maxResults = Math.min(Math.max(options.maxResults ?? 30, 1), 100);
    const hits: SearchHit[] = [];

    const hasRg = await this.checkRipgrep();

    for (const repoId of options.targetRepos) {
      if (hits.length >= maxResults) break;
      const meta = await this.registry.getMetadataAsync(repoId);
      if (!meta || !meta.exists) continue;

      const remaining = maxResults - hits.length;
      // When a specific branch is requested on a git repo, search that exact branch via `git grep`
      if (options.branch && hasGitRepo(meta.absPath)) {
        try {
          const branchHits = await searchGitRefWithGrep(
            meta.id,
            meta.absPath,
            options.branch,
            options.query,
            {
              fileGlob: options.fileGlob,
              isRegex: options.isRegex,
              maxResults: remaining,
            }
          );
          hits.push(...branchHits);
        } catch {
          // Branch may not exist on every repo in a multi-repo search -> skip repo cleanly
        }
        continue;
      }

      const repoHits = hasRg
        ? await this.searchRepoWithRg(meta.id, meta.absPath, meta.headSha, options, remaining, meta.defaultBranch)
        : this.searchRepoInNode(meta.id, meta.absPath, meta.headSha, options, remaining, meta.defaultBranch);

      hits.push(...repoHits);
    }

    return hits;
  }

  private async checkRipgrep(): Promise<boolean> {
    if (this.rgAvailable !== undefined) return this.rgAvailable;
    try {
      await execFileAsync("rg", ["--version"]);
      this.rgAvailable = true;
    } catch {
      this.rgAvailable = false;
    }
    return this.rgAvailable;
  }

  private async searchRepoWithRg(
    repoId: string,
    repoRoot: string,
    headSha: string,
    options: SearchOptions,
    limit: number,
    defaultBranch?: string
  ): Promise<SearchHit[]> {
    const args = ["--json", "--line-number", "--max-count", String(limit)];
    if (!options.isRegex) args.push("--fixed-strings");
    if (options.fileGlob) args.push("--glob", options.fileGlob);
    for (const dir of NOISE_DIRS) {
      args.push("--glob", `!${dir}/**`);
    }
    args.push("--", options.query, ".");

    let stdout = "";
    try {
      const res = await execFileAsync("rg", args, {
        cwd: repoRoot,
        maxBuffer: 4 * 1024 * 1024,
        timeout: RG_TIMEOUT_MS,
      });
      stdout = res.stdout;
    } catch (err: unknown) {
      const execErr = err as { code?: number | string; stderr?: string };
      // ripgrep exits with status 1 when there are 0 matches
      if (execErr.code === 1) return [];
      // Exit code 2 indicates invalid regex/glob syntax — surface directly instead of masking
      if (execErr.code === 2) {
        throw new Error(`Invalid search pattern: ${(execErr.stderr ?? "").trim() || options.query}`);
      }
      // Fall back to Node walker only on operational/environment failure
      return this.searchRepoInNode(repoId, repoRoot, headSha, options, limit, defaultBranch);
    }

    const hits: SearchHit[] = [];
    for (const line of stdout.split(/\r?\n/)) {
      if (!line || hits.length >= limit) continue;
      const ev = JSON.parse(line) as {
        type?: string;
        data?: {
          path?: { text?: string };
          line_number?: number;
          lines?: { text?: string };
        };
      };
      if (ev.type !== "match" || !ev.data?.path?.text) continue;
      const relPath = ev.data.path.text.replace(/^\.\//, "").replace(/\\/g, "/");
      if (isSensitivePath(relPath)) continue;

      const lineNum = ev.data.line_number ?? 1;
      hits.push({
        repo: repoId,
        branch: defaultBranch,
        commitSha: headSha,
        path: relPath,
        line: lineNum,
        preview: (ev.data.lines?.text ?? "").trimEnd().slice(0, 300),
        citation: formatCitation(repoId, headSha, relPath, lineNum, undefined, defaultBranch),
      });
    }
    return hits;
  }

  private searchRepoInNode(
    repoId: string,
    repoRoot: string,
    headSha: string,
    options: SearchOptions,
    limit: number,
    defaultBranch?: string
  ): SearchHit[] {
    const hits: SearchHit[] = [];
    const matcher = options.isRegex
      ? compileSafeRegex(options.query)
      : undefined;
    const globRegex = options.fileGlob ? compileSimpleGlob(options.fileGlob) : undefined;

    function walk(dir: string): void {
      if (hits.length >= limit) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (hits.length >= limit) return;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (!NOISE_DIRS.has(entry.name)) walk(full);
          continue;
        }
        const relPath = path.relative(repoRoot, full).replace(/\\/g, "/");
        if (isSensitivePath(relPath)) continue;
        if (globRegex && !globRegex.test(relPath)) continue;

        let stat: fs.Stats;
        try {
          stat = fs.statSync(full);
        } catch {
          continue;
        }
        // Skip binary/huge files > 2MB in fallback walker
        if (stat.size > 2 * 1024 * 1024) continue;

        let text: string;
        try {
          text = fs.readFileSync(full, "utf8");
        } catch {
          continue;
        }
        if (text.includes("\0")) continue;

        const lines = text.split(/\r?\n/);
        for (let i = 0; i < lines.length && hits.length < limit; i++) {
          const matched = matcher ? matcher.test(lines[i]) : lines[i].includes(options.query);
          if (matched) {
            hits.push({
              repo: repoId,
              branch: defaultBranch,
              commitSha: headSha,
              path: relPath,
              line: i + 1,
              preview: lines[i].trimEnd().slice(0, 300),
              citation: formatCitation(repoId, headSha, relPath, i + 1, undefined, defaultBranch),
            });
          }
        }
      }
    }

    walk(repoRoot);
    return hits;
  }
}

function compileSimpleGlob(glob: string): RegExp {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".");
  return new RegExp(`(^|/)${escaped}$`, "i");
}
