import { formatCitation, isSensitivePath } from "../code/fsGuard.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { SearchHit } from "../types.js";

export interface SearchOptions {
  query: string;
  targetRepos: string[];
  branch?: string;
  fileGlob?: string;
  isRegex?: boolean;
  maxResults?: number;
}

export interface SearchBackend {
  readonly name: string;
  search(options: SearchOptions): Promise<SearchHit[]>;
}

const MAX_REGEX_LENGTH = 500;

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Escapes slashes inside a user regex so it can be wrapped safely inside a Zoekt
 * `c:/.../` content-regex atom, preventing Zoekt operator/clause injection (e.g. `OR r:secret`).
 */
function formatZoektRegexAtom(pattern: string): string {
  if (pattern.length > MAX_REGEX_LENGTH) {
    throw new Error(`Regex query exceeds max length of ${MAX_REGEX_LENGTH} characters`);
  }
  // Reject newlines/NUL which could break query parsing
  if (/[\r\n\0]/.test(pattern)) {
    throw new Error("Regex query must be single-line");
  }
  // Validate regex syntax before forwarding
  new RegExp(pattern);
  const escapedSlashes = pattern.replace(/(^|[^\\])\//g, "$1\\/");
  return `c:/${escapedSlashes}/`;
}

/**
 * Builds a Zoekt query that enforces repository ACLs (and optional branch filter)
 * at query time ("permission pushdown"). Unauthorized repositories are never matched.
 */
export function buildZoektQuery(options: SearchOptions): string {
  const repoPattern = options.targetRepos.map(escapeRegex).join("|");
  const clauses: string[] = [`r:^(${repoPattern})$`];

  if (options.branch) {
    clauses.push(`b:^${escapeRegex(options.branch)}$`);
  }

  if (options.fileGlob) {
    const fileRegex = globToRegex(options.fileGlob);
    clauses.push(`f:${fileRegex}`);
  }

  const term = options.isRegex
    ? formatZoektRegexAtom(options.query)
    : `c:${JSON.stringify(options.query)}`;
  clauses.push(term);
  return clauses.join(" ");
}

function globToRegex(glob: string): string {
  const escaped = glob
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replace(/\*\*/g, ".*")
    .replace(/\*/g, "[^/]*")
    .replace(/\?/g, ".");
  return `(${escaped})$`;
}

interface ZoektLineMatch {
  LineNumber?: number;
  Line?: string;
}

interface ZoektFileMatch {
  Repository?: string;
  FileName?: string;
  Branches?: string[];
  Version?: string;
  LineMatches?: ZoektLineMatch[];
}

interface ZoektApiResponse {
  Result?: {
    Files?: ZoektFileMatch[];
  };
}

export class ZoektSearchBackend implements SearchBackend {
  readonly name = "zoekt";
  private readonly zoektUrl: string;
  private readonly registry: RepoRegistry;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(
    zoektUrl: string,
    registry: RepoRegistry,
    fetchImpl: typeof fetch = fetch,
    timeoutMs = 15_000
  ) {
    this.zoektUrl = zoektUrl.replace(/\/+$/, "");
    this.registry = registry;
    this.fetchImpl = fetchImpl;
    this.timeoutMs = timeoutMs;
  }

  async isHealthy(): Promise<boolean> {
    try {
      const res = await this.fetchImpl(`${this.zoektUrl}/`, {
        signal: AbortSignal.timeout(1500),
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  async search(options: SearchOptions): Promise<SearchHit[]> {
    if (options.targetRepos.length === 0) return [];

    const maxResults = Math.min(Math.max(options.maxResults ?? 30, 1), 100);
    const zoektQuery = buildZoektQuery(options);

    const res = await this.fetchImpl(`${this.zoektUrl}/api/search`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: AbortSignal.timeout(this.timeoutMs),
      body: JSON.stringify({
        Q: zoektQuery,
        Opts: {
          TotalMaxMatchCount: maxResults,
          MaxDocDisplayCount: maxResults,
        },
      }),
    });

    if (!res.ok) {
      throw new Error(`Zoekt search failed (${res.status}): ${await res.text()}`);
    }

    const payload = (await res.json()) as ZoektApiResponse;
    const files = payload.Result?.Files ?? [];
    const allowedSet = new Set(options.targetRepos);
    const hits: SearchHit[] = [];

    for (const file of files) {
      const repoId = file.Repository ?? "";
      const fileName = file.FileName ?? "";
      // Defense-in-depth double check even though Zoekt already filtered by r:^(...)$
      if (!allowedSet.has(repoId) || isSensitivePath(fileName)) continue;

      const meta = await this.registry.getMetadataAsync(repoId);
      const sha = file.Version?.slice(0, 8) || meta?.headSha || "unknown";
      const branch = options.branch ?? file.Branches?.[0] ?? meta?.defaultBranch;

      for (const match of file.LineMatches ?? []) {
        if (hits.length >= maxResults) return hits;
        const lineNum = match.LineNumber ?? 1;
        const decoded = match.Line
          ? Buffer.from(match.Line, "base64").toString("utf8").trimEnd()
          : "";
        hits.push({
          repo: repoId,
          branch,
          commitSha: sha,
          path: fileName,
          line: lineNum,
          preview: decoded.slice(0, 300),
          citation: formatCitation(repoId, sha, fileName, lineNum, undefined, branch),
        });
      }
    }

    return hits;
  }
}
