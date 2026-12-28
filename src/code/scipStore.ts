import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openWalSqlite, runInTransaction } from "../storage/sqliteDb.js";
import { formatCitation, isSensitivePath } from "./fsGuard.js";
import { sanitizeGitRelPath } from "./gitObjects.js";
import {
  decodeScipBinary,
  extractScipSymbolTerms,
  SCIP_ROLE_DEFINITION,
  type ScipIndex,
} from "./scipProto.js";

export interface ScipQueryHit {
  repo: string;
  branch: string;
  commitSha: string;
  path: string;
  line: number;
  column: number;
  role: "definition" | "reference";
  symbolId: string;
  displayName?: string;
  documentation?: string;
  citation: string;
  source: "scip";
}

export interface ScipIndexedBranchEntry {
  repoId: string;
  branch: string;
  commitSha: string;
  symbolCount: number;
  occurrenceCount: number;
  importedAt: string;
}

/**
 * Production L2 compiler-accurate SCIP symbol store backed by Node 22 native SQLite (WAL mode).
 *
 * Key upgrades over in-memory JSON:
 * - Zero V8 heap bloat across 50+ repos x multiple branches (indexed B-Tree disk queries).
 * - Multi-branch SCIP storage keyed by (repo_id, branch).
 * - Cross-repo exact SCIP symbol_id linkage (e.g. shared Maven/Protobuf/C++ header symbols
 *   connecting definitions in Repo A to references in Repo B/C, strictly within authorized repos).
 */
export class ScipIndexStore {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(scipDirOrFile: string) {
    this.dbPath = scipDirOrFile.endsWith(".sqlite")
      ? path.resolve(scipDirOrFile)
      : path.resolve(scipDirOrFile, "scip.sqlite");
    this.db = openWalSqlite(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scip_repo_branches (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        symbol_count INTEGER NOT NULL,
        occurrence_count INTEGER NOT NULL,
        PRIMARY KEY (repo_id, branch)
      );

      CREATE TABLE IF NOT EXISTS scip_symbols (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        symbol_id TEXT NOT NULL,
        display_name TEXT,
        documentation TEXT,
        PRIMARY KEY (repo_id, branch, symbol_id)
      );

      CREATE TABLE IF NOT EXISTS scip_symbol_terms (
        term_lower TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        symbol_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scip_occurrences (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        symbol_id TEXT NOT NULL,
        path TEXT NOT NULL,
        line INTEGER NOT NULL,
        col INTEGER NOT NULL,
        role TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_scip_terms_lookup
        ON scip_symbol_terms (term_lower, repo_id, branch);
      CREATE INDEX IF NOT EXISTS idx_scip_terms_repo_branch
        ON scip_symbol_terms (repo_id, branch);
      CREATE INDEX IF NOT EXISTS idx_scip_occ_sym
        ON scip_occurrences (symbol_id, repo_id, branch, role);
      CREATE INDEX IF NOT EXISTS idx_scip_occ_repo_branch
        ON scip_occurrences (repo_id, branch);
      CREATE INDEX IF NOT EXISTS idx_scip_sym_id
        ON scip_symbols (symbol_id);
    `);
  }

  close(): void {
    this.db.close();
  }

  hasIndex(repoId: string, branch?: string): boolean {
    if (branch) {
      const row = this.db
        .prepare("SELECT 1 AS ok FROM scip_repo_branches WHERE repo_id = ? AND branch = ? LIMIT 1")
        .get(repoId, branch);
      return Boolean(row);
    }
    const row = this.db
      .prepare("SELECT 1 AS ok FROM scip_repo_branches WHERE repo_id = ? LIMIT 1")
      .get(repoId);
    return Boolean(row);
  }

  removeRepo(repoId: string, branch?: string): void {
    runInTransaction(this.db, () => {
      if (branch) {
        this.db.prepare("DELETE FROM scip_occurrences WHERE repo_id = ? AND branch = ?").run(repoId, branch);
        this.db.prepare("DELETE FROM scip_symbol_terms WHERE repo_id = ? AND branch = ?").run(repoId, branch);
        this.db.prepare("DELETE FROM scip_symbols WHERE repo_id = ? AND branch = ?").run(repoId, branch);
        this.db.prepare("DELETE FROM scip_repo_branches WHERE repo_id = ? AND branch = ?").run(repoId, branch);
      } else {
        this.db.prepare("DELETE FROM scip_occurrences WHERE repo_id = ?").run(repoId);
        this.db.prepare("DELETE FROM scip_symbol_terms WHERE repo_id = ?").run(repoId);
        this.db.prepare("DELETE FROM scip_symbols WHERE repo_id = ?").run(repoId);
        this.db.prepare("DELETE FROM scip_repo_branches WHERE repo_id = ?").run(repoId);
      }
    });
  }

  listIndexedRepos(): ScipIndexedBranchEntry[] {
    const rows = this.db
      .prepare(
        `SELECT repo_id, branch, commit_sha, symbol_count, occurrence_count, imported_at
         FROM scip_repo_branches
         ORDER BY repo_id ASC, branch ASC`
      )
      .all() as Array<{
      repo_id: string;
      branch: string;
      commit_sha: string;
      symbol_count: number;
      occurrence_count: number;
      imported_at: string;
    }>;

    return rows.map((r) => ({
      repoId: r.repo_id,
      branch: r.branch,
      commitSha: r.commit_sha,
      symbolCount: r.symbol_count,
      occurrenceCount: r.occurrence_count,
      importedAt: r.imported_at,
    }));
  }

  countIndexedDistinctRepos(): number {
    const row = this.db
      .prepare("SELECT COUNT(DISTINCT repo_id) AS cnt FROM scip_repo_branches")
      .get() as { cnt: number };
    return row?.cnt ?? 0;
  }

  /**
   * Imports a binary `.scip` file (from `scip-java` / `scip-clang`) for a specific (repoId, branch)
   * atomically inside a single SQLite transaction.
   */
  importScipBuffer(
    repoId: string,
    buffer: Uint8Array,
    commitSha = "unknown",
    branch = "main"
  ): { repoId: string; branch: string; symbolCount: number; occurrenceCount: number } {
    const cleanBranch = branch.trim() || "main";
    const parsed: ScipIndex = decodeScipBinary(buffer);
    const infoMap = new Map<string, { displayName?: string; documentation?: string }>();

    for (const doc of parsed.documents) {
      let safePath: string;
      try {
        safePath = sanitizeGitRelPath(doc.relativePath);
      } catch {
        continue;
      }
      if (!safePath || isSensitivePath(safePath)) continue;
      for (const info of doc.symbols) {
        if (info.symbol.startsWith("local ")) continue;
        infoMap.set(info.symbol, {
          displayName: info.displayName,
          documentation: info.documentation.join("\n").trim() || undefined,
        });
      }
    }

    const symbolsToInsert = new Map<
      string,
      { displayName: string | null; documentation: string | null; terms: string[] }
    >();
    const occurrencesToInsert: Array<{
      symbolId: string;
      path: string;
      line: number;
      col: number;
      role: "definition" | "reference";
    }> = [];

    for (const doc of parsed.documents) {
      let safePath: string;
      try {
        safePath = sanitizeGitRelPath(doc.relativePath);
      } catch {
        continue;
      }
      if (!safePath || isSensitivePath(safePath)) continue;

      for (const occ of doc.occurrences) {
        if (occ.symbol.startsWith("local ")) continue;
        const info = infoMap.get(occ.symbol);
        if (!symbolsToInsert.has(occ.symbol)) {
          const terms = extractScipSymbolTerms(occ.symbol, info?.displayName);
          if (terms.length === 0) continue;
          symbolsToInsert.set(occ.symbol, {
            displayName: info?.displayName ?? null,
            documentation: info?.documentation ?? null,
            terms,
          });
        }

        const isDef = (occ.symbolRoles & SCIP_ROLE_DEFINITION) !== 0;
        occurrencesToInsert.push({
          symbolId: occ.symbol,
          path: safePath,
          line: occ.line,
          col: occ.col,
          role: isDef ? "definition" : "reference",
        });
      }
    }

    const importedAt = new Date().toISOString();

    runInTransaction(this.db, () => {
      this.db.prepare("DELETE FROM scip_occurrences WHERE repo_id = ? AND branch = ?").run(repoId, cleanBranch);
      this.db.prepare("DELETE FROM scip_symbol_terms WHERE repo_id = ? AND branch = ?").run(repoId, cleanBranch);
      this.db.prepare("DELETE FROM scip_symbols WHERE repo_id = ? AND branch = ?").run(repoId, cleanBranch);

      const insertSym = this.db.prepare(
        "INSERT INTO scip_symbols (repo_id, branch, symbol_id, display_name, documentation) VALUES (?, ?, ?, ?, ?)"
      );
      const insertTerm = this.db.prepare(
        "INSERT INTO scip_symbol_terms (term_lower, repo_id, branch, symbol_id) VALUES (?, ?, ?, ?)"
      );
      const insertOcc = this.db.prepare(
        "INSERT INTO scip_occurrences (repo_id, branch, symbol_id, path, line, col, role) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );

      for (const [symbolId, meta] of symbolsToInsert.entries()) {
        insertSym.run(repoId, cleanBranch, symbolId, meta.displayName, meta.documentation);
        const dedupTerms = new Set(meta.terms.map((t) => t.toLowerCase()));
        for (const termLower of dedupTerms) {
          insertTerm.run(termLower, repoId, cleanBranch, symbolId);
        }
      }

      for (const occ of occurrencesToInsert) {
        insertOcc.run(repoId, cleanBranch, occ.symbolId, occ.path, occ.line, occ.col, occ.role);
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO scip_repo_branches
           (repo_id, branch, commit_sha, imported_at, symbol_count, occurrence_count)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(
          repoId,
          cleanBranch,
          commitSha,
          importedAt,
          symbolsToInsert.size,
          occurrencesToInsert.length
        );
    });

    return {
      repoId,
      branch: cleanBranch,
      symbolCount: symbolsToInsert.size,
      occurrenceCount: occurrencesToInsert.length,
    };
  }

  /**
   * Resolves which (repo, branch) pairs in `targetRepos` have SCIP indexes loaded.
   * When `branch` is specified, only repos indexed on that exact branch are covered.
   * When `branch` is omitted, each repo resolves its preferred default branch or most recent SCIP branch.
   */
  private resolveCoveredBranches(
    targetRepos: string[],
    branch?: string,
    defaultBranches?: Map<string, string>
  ): {
    covered: Array<{ repoId: string; branch: string; commitSha: string }>;
    missingRepos: string[];
  } {
    if (targetRepos.length === 0) return { covered: [], missingRepos: [] };

    const placeholders = targetRepos.map(() => "?").join(", ");
    const rows = (
      branch
        ? this.db
            .prepare(
              `SELECT repo_id, branch, commit_sha, imported_at
               FROM scip_repo_branches
               WHERE repo_id IN (${placeholders}) AND branch = ?`
            )
            .all(...targetRepos, branch)
        : this.db
            .prepare(
              `SELECT repo_id, branch, commit_sha, imported_at
               FROM scip_repo_branches
               WHERE repo_id IN (${placeholders})
               ORDER BY imported_at DESC`
            )
            .all(...targetRepos)
    ) as Array<{ repo_id: string; branch: string; commit_sha: string; imported_at: string }>;

    const byRepo = new Map<string, Array<{ branch: string; commitSha: string }>>();
    for (const r of rows) {
      const list = byRepo.get(r.repo_id) ?? [];
      list.push({ branch: r.branch, commitSha: r.commit_sha });
      byRepo.set(r.repo_id, list);
    }

    const covered: Array<{ repoId: string; branch: string; commitSha: string }> = [];
    const missingRepos: string[] = [];

    for (const repoId of targetRepos) {
      const candidates = byRepo.get(repoId);
      if (!candidates || candidates.length === 0) {
        missingRepos.push(repoId);
        continue;
      }
      const preferredBranch = branch ?? defaultBranches?.get(repoId) ?? "main";
      const chosen = candidates.find((c) => c.branch === preferredBranch) ?? candidates[0];
      covered.push({ repoId, branch: chosen.branch, commitSha: chosen.commitSha });
    }

    return { covered, missingRepos };
  }

  /**
   * Queries compiler-accurate symbol definitions and/or references strictly within `targetRepos`,
   * supporting multi-branch SCIP AND cross-repo exact SCIP symbol_id linkage.
   */
  querySymbol(
    targetRepos: string[],
    symbolQuery: string,
    mode: "definition" | "references" | "all" = "all",
    maxResults = 30,
    options: { branch?: string; defaultBranches?: Map<string, string> } = {}
  ): {
    hits: ScipQueryHit[];
    coveredRepos: string[];
    missingRepos: string[];
    crossRepoSymbols: Array<{
      symbolId: string;
      definedIn: string[];
      referencedIn: string[];
    }>;
  } {
    const { covered, missingRepos } = this.resolveCoveredBranches(
      targetRepos,
      options.branch,
      options.defaultBranches
    );
    const coveredRepos = covered.map((c) => c.repoId);
    if (covered.length === 0) {
      return { hits: [], coveredRepos: [], missingRepos, crossRepoSymbols: [] };
    }

    const queryTrimmed = symbolQuery.trim();
    const queryLower = queryTrimmed.toLowerCase();
    const commitByKey = new Map(covered.map((c) => [`${c.repoId}\0${c.branch}`, c.commitSha]));

    // Build `(repo_id = ? AND branch = ?)` OR filter so each repo queries its exact resolved branch
    const pairClause = covered.map(() => "(repo_id = ? AND branch = ?)").join(" OR ");
    const pairParams = covered.flatMap((c) => [c.repoId, c.branch]);

    // Step 1: Resolve matching global SCIP symbol_ids (exact term match, exact symbol_id, or substring)
    let matchedSymbolIds = (
      this.db
        .prepare(
          `SELECT DISTINCT symbol_id
           FROM scip_symbol_terms
           WHERE term_lower = ? AND (${pairClause})
           LIMIT 50`
        )
        .all(queryLower, ...pairParams) as Array<{ symbol_id: string }>
    ).map((r) => r.symbol_id);

    if (matchedSymbolIds.length === 0) {
      // Fallback: match exact or substring on canonical SCIP symbol_id (useful when caller passes full SCIP URI)
      matchedSymbolIds = (
        this.db
          .prepare(
            `SELECT DISTINCT symbol_id
             FROM scip_symbols
             WHERE (${pairClause}) AND (symbol_id = ? OR lower(symbol_id) LIKE ?)
             LIMIT 50`
          )
          .all(...pairParams, queryTrimmed, `%${queryLower}%`) as Array<{ symbol_id: string }>
      ).map((r) => r.symbol_id);
    }

    if (matchedSymbolIds.length === 0) {
      return { hits: [], coveredRepos, missingRepos, crossRepoSymbols: [] };
    }

    const symPlaceholders = matchedSymbolIds.map(() => "?").join(", ");
    const roleClause =
      mode === "definition"
        ? "AND o.role = 'definition'"
        : mode === "references"
          ? "AND o.role = 'reference'"
          : "";

    const pairClauseAliased = covered.map(() => "(o.repo_id = ? AND o.branch = ?)").join(" OR ");

    // Step 2: Fetch occurrences across ALL covered authorized repos sharing those exact global symbol_ids
    const occRows = this.db
      .prepare(
        `SELECT o.repo_id, o.branch, o.symbol_id, o.path, o.line, o.col, o.role,
                s.display_name, s.documentation
         FROM scip_occurrences o
         LEFT JOIN scip_symbols s
           ON s.repo_id = o.repo_id AND s.branch = o.branch AND s.symbol_id = o.symbol_id
         WHERE o.symbol_id IN (${symPlaceholders})
           AND (${pairClauseAliased})
           ${roleClause}
         ORDER BY CASE WHEN o.role = 'definition' THEN 0 ELSE 1 END, o.repo_id ASC, o.path ASC, o.line ASC
         LIMIT ?`
      )
      .all(...matchedSymbolIds, ...pairParams, maxResults) as Array<{
      repo_id: string;
      branch: string;
      symbol_id: string;
      path: string;
      line: number;
      col: number;
      role: "definition" | "reference";
      display_name: string | null;
      documentation: string | null;
    }>;

    // Step 3: Build cross-repo symbol linkage summary strictly from authorized covered repos
    const linkRows = this.db
      .prepare(
        `SELECT DISTINCT symbol_id, repo_id, role
         FROM scip_occurrences
         WHERE symbol_id IN (${symPlaceholders})
           AND (${pairClause})`
      )
      .all(...matchedSymbolIds, ...pairParams) as Array<{
      symbol_id: string;
      repo_id: string;
      role: "definition" | "reference";
    }>;

    const linkageMap = new Map<string, { defs: Set<string>; refs: Set<string> }>();
    for (const row of linkRows) {
      let entry = linkageMap.get(row.symbol_id);
      if (!entry) {
        entry = { defs: new Set(), refs: new Set() };
        linkageMap.set(row.symbol_id, entry);
      }
      if (row.role === "definition") entry.defs.add(row.repo_id);
      else entry.refs.add(row.repo_id);
    }

    const crossRepoSymbols = [...linkageMap.entries()]
      .filter(([, v]) => new Set([...v.defs, ...v.refs]).size > 1)
      .map(([symbolId, v]) => ({
        symbolId,
        definedIn: [...v.defs].sort(),
        referencedIn: [...v.refs].sort(),
      }));

    const hits: ScipQueryHit[] = occRows.map((row) => {
      const sha = commitByKey.get(`${row.repo_id}\0${row.branch}`) ?? "unknown";
      return {
        repo: row.repo_id,
        branch: row.branch,
        commitSha: sha,
        path: row.path,
        line: row.line,
        column: row.col,
        role: row.role,
        symbolId: row.symbol_id,
        displayName: row.display_name ?? undefined,
        documentation: row.documentation ?? undefined,
        citation: formatCitation(row.repo_id, sha, row.path, row.line, undefined, row.branch),
        source: "scip",
      };
    });

    return { hits, coveredRepos, missingRepos, crossRepoSymbols };
  }
}
