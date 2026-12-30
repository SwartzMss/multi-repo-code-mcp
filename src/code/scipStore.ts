import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  checkpointWal,
  openWalSqlite,
  optimizeAndCloseSqlite,
  runInTransaction,
} from "../storage/sqliteDb.js";
import type { CallGraphNode } from "../types.js";
import type { BranchGraphEdge, BranchGraphNode, BranchGraphResult, CallGraphQueryResult } from "./callGraph.js";
import { formatCitation, isSensitivePath } from "./fsGuard.js";
import { sanitizeGitRelPath } from "./gitObjects.js";
import {
  decodeScipBinary,
  extractScipSymbolTerms,
  parseScipSymbolMeta,
  SCIP_ROLE_DEFINITION,
  type ScipIndex,
  type ScipParsedSymbolMeta,
} from "./scipProto.js";

export const DEFAULT_SCIP_VARIANT = "default";

export interface ScipQueryHit {
  repo: string;
  branch: string;
  variant: string;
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
  variant: string;
  commitSha: string;
  symbolCount: number;
  occurrenceCount: number;
  importedAt: string;
}

export interface PlatformVariantSummary {
  repo: string;
  branch: string;
  indexedVariants: string[];
  compiledIn: Array<{
    variant: string;
    commitSha: string;
    definitions: string[];
    referenceCount: number;
  }>;
  notCompiledIn: string[];
}

function normalizeVariant(variant?: string): string {
  const clean = (variant ?? "").trim();
  return clean || DEFAULT_SCIP_VARIANT;
}

/**
 * Production L2 compiler-accurate SCIP symbol store backed by Node 22 native SQLite (WAL mode).
 *
 * Key capabilities:
 * - Zero V8 heap bloat across 50+ repos x multiple branches x multiple build variants (QNX / Android / T-Box).
 * - Multi-branch & multi-platform SCIP storage keyed by (repo_id, branch, variant).
 * - Platform compilation diff matrix (`platformMatrix`): instantly shows which platforms compiled a symbol
 *   (and which implementation file/line) vs which platforms excluded it via `#ifdef` or build config.
 * - Cross-repo exact SCIP symbol_id linkage strictly within authorized repos.
 */
export class ScipIndexStore {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;
  private readonly graphModelCache = new Map<string, ScipGraphModel>();

  constructor(scipDirOrFile: string) {
    this.dbPath = scipDirOrFile.endsWith(".sqlite")
      ? path.resolve(scipDirOrFile)
      : path.resolve(scipDirOrFile, "scip.sqlite");
    this.db = openWalSqlite(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    // Check if an older v1 schema (without `variant` column) exists and migrate atomically
    const existingCols = this.db
      .prepare("PRAGMA table_info(scip_repo_branches)")
      .all() as Array<{ name: string }>;

    if (existingCols.length > 0 && !existingCols.some((c) => c.name === "variant")) {
      this.migrateToMultiVariantSchema();
    } else {
      this.createLatestTables();
    }

    // Additive non-breaking schema upgrades for SCIP L2 call-graph precision
    const symCols = this.db.prepare("PRAGMA table_info(scip_symbols)").all() as Array<{ name: string }>;
    if (!symCols.some((c) => c.name === "kind")) {
      this.db.exec("ALTER TABLE scip_symbols ADD COLUMN kind TEXT");
    }
    const occCols = this.db.prepare("PRAGMA table_info(scip_occurrences)").all() as Array<{ name: string }>;
    if (!occCols.some((c) => c.name === "end_line")) {
      this.db.exec("ALTER TABLE scip_occurrences ADD COLUMN end_line INTEGER");
    }
    this.db.exec(
      "CREATE INDEX IF NOT EXISTS idx_scip_occ_path ON scip_occurrences (repo_id, branch, variant, path, line)"
    );
  }

  private createLatestTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS scip_repo_branches (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        variant TEXT NOT NULL DEFAULT 'default',
        commit_sha TEXT NOT NULL,
        imported_at TEXT NOT NULL,
        symbol_count INTEGER NOT NULL,
        occurrence_count INTEGER NOT NULL,
        PRIMARY KEY (repo_id, branch, variant)
      );

      CREATE TABLE IF NOT EXISTS scip_symbols (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        variant TEXT NOT NULL DEFAULT 'default',
        symbol_id TEXT NOT NULL,
        display_name TEXT,
        documentation TEXT,
        kind TEXT,
        PRIMARY KEY (repo_id, branch, variant, symbol_id)
      );

      CREATE TABLE IF NOT EXISTS scip_symbol_terms (
        term_lower TEXT NOT NULL,
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        variant TEXT NOT NULL DEFAULT 'default',
        symbol_id TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS scip_occurrences (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        variant TEXT NOT NULL DEFAULT 'default',
        symbol_id TEXT NOT NULL,
        path TEXT NOT NULL,
        line INTEGER NOT NULL,
        col INTEGER NOT NULL,
        role TEXT NOT NULL,
        end_line INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_scip_terms_lookup
        ON scip_symbol_terms (term_lower, repo_id, branch, variant);
      CREATE INDEX IF NOT EXISTS idx_scip_terms_repo_branch
        ON scip_symbol_terms (repo_id, branch, variant);
      CREATE INDEX IF NOT EXISTS idx_scip_occ_sym
        ON scip_occurrences (symbol_id, repo_id, branch, variant, role);
      CREATE INDEX IF NOT EXISTS idx_scip_occ_repo_branch
        ON scip_occurrences (repo_id, branch, variant);
      CREATE INDEX IF NOT EXISTS idx_scip_sym_id
        ON scip_symbols (symbol_id);
    `);
  }

  private migrateToMultiVariantSchema(): void {
    runInTransaction(this.db, () => {
      this.db.exec(`
        ALTER TABLE scip_repo_branches RENAME TO _old_scip_repo_branches;
        ALTER TABLE scip_symbols RENAME TO _old_scip_symbols;
        ALTER TABLE scip_symbol_terms RENAME TO _old_scip_symbol_terms;
        ALTER TABLE scip_occurrences RENAME TO _old_scip_occurrences;
        DROP INDEX IF EXISTS idx_scip_terms_lookup;
        DROP INDEX IF EXISTS idx_scip_terms_repo_branch;
        DROP INDEX IF EXISTS idx_scip_occ_sym;
        DROP INDEX IF EXISTS idx_scip_occ_repo_branch;
        DROP INDEX IF EXISTS idx_scip_sym_id;
      `);

      this.createLatestTables();

      this.db.exec(`
        INSERT INTO scip_repo_branches (repo_id, branch, variant, commit_sha, imported_at, symbol_count, occurrence_count)
        SELECT repo_id, branch, 'default', commit_sha, imported_at, symbol_count, occurrence_count
        FROM _old_scip_repo_branches;

        INSERT INTO scip_symbols (repo_id, branch, variant, symbol_id, display_name, documentation)
        SELECT repo_id, branch, 'default', symbol_id, display_name, documentation
        FROM _old_scip_symbols;

        INSERT INTO scip_symbol_terms (term_lower, repo_id, branch, variant, symbol_id)
        SELECT term_lower, repo_id, branch, 'default', symbol_id
        FROM _old_scip_symbol_terms;

        INSERT INTO scip_occurrences (repo_id, branch, variant, symbol_id, path, line, col, role)
        SELECT repo_id, branch, 'default', symbol_id, path, line, col, role
        FROM _old_scip_occurrences;

        DROP TABLE _old_scip_occurrences;
        DROP TABLE _old_scip_symbol_terms;
        DROP TABLE _old_scip_symbols;
        DROP TABLE _old_scip_repo_branches;
      `);
    });
  }

  close(): void {
    optimizeAndCloseSqlite(this.db);
  }

  hasIndex(repoId: string, branch?: string, variant?: string): boolean {
    if (branch && variant) {
      const row = this.db
        .prepare(
          "SELECT 1 AS ok FROM scip_repo_branches WHERE repo_id = ? AND branch = ? AND variant = ? LIMIT 1"
        )
        .get(repoId, branch, normalizeVariant(variant));
      return Boolean(row);
    }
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

  listRepoVariants(repoId: string, branch?: string): string[] {
    const rows = (
      branch
        ? this.db
            .prepare(
              "SELECT DISTINCT variant FROM scip_repo_branches WHERE repo_id = ? AND branch = ? ORDER BY variant ASC"
            )
            .all(repoId, branch)
        : this.db
            .prepare(
              "SELECT DISTINCT variant FROM scip_repo_branches WHERE repo_id = ? ORDER BY variant ASC"
            )
            .all(repoId)
    ) as Array<{ variant: string }>;
    return rows.map((r) => r.variant);
  }

  removeRepo(repoId: string, branch?: string, variant?: string): void {
    this.invalidateGraphModelCache(repoId);
    runInTransaction(this.db, () => {
      if (branch && variant) {
        const v = normalizeVariant(variant);
        this.db.prepare("DELETE FROM scip_occurrences WHERE repo_id = ? AND branch = ? AND variant = ?").run(repoId, branch, v);
        this.db.prepare("DELETE FROM scip_symbol_terms WHERE repo_id = ? AND branch = ? AND variant = ?").run(repoId, branch, v);
        this.db.prepare("DELETE FROM scip_symbols WHERE repo_id = ? AND branch = ? AND variant = ?").run(repoId, branch, v);
        this.db.prepare("DELETE FROM scip_repo_branches WHERE repo_id = ? AND branch = ? AND variant = ?").run(repoId, branch, v);
      } else if (branch) {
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
    checkpointWal(this.db, "TRUNCATE");
  }

  listIndexedRepos(): ScipIndexedBranchEntry[] {
    const rows = this.db
      .prepare(
        `SELECT repo_id, branch, variant, commit_sha, symbol_count, occurrence_count, imported_at
         FROM scip_repo_branches
         ORDER BY repo_id ASC, branch ASC, variant ASC`
      )
      .all() as Array<{
      repo_id: string;
      branch: string;
      variant: string;
      commit_sha: string;
      symbol_count: number;
      occurrence_count: number;
      imported_at: string;
    }>;

    return rows.map((r) => ({
      repoId: r.repo_id,
      branch: r.branch,
      variant: r.variant,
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
   * Imports a binary `.scip` file (from `scip-java` / `scip-clang` / `scip-typescript`) for a specific
   * `(repoId, branch, variant)` atomically inside a single SQLite transaction.
   * Example variants for shared automotive codebases: `"qnx"`, `"android"`, `"tbox"`.
   */
  importScipBuffer(
    repoId: string,
    buffer: Uint8Array,
    commitSha = "unknown",
    branch = "main",
    variant = DEFAULT_SCIP_VARIANT
  ): {
    repoId: string;
    branch: string;
    variant: string;
    symbolCount: number;
    occurrenceCount: number;
  } {
    const cleanBranch = branch.trim() || "main";
    const cleanVariant = normalizeVariant(variant);
    const parsed: ScipIndex = decodeScipBinary(buffer);
    const infoMap = new Map<string, { displayName?: string; documentation?: string; kind?: number }>();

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
          kind: info.kind,
        });
      }
    }

    const symbolsToInsert = new Map<
      string,
      { displayName: string | null; documentation: string | null; kind: string; terms: string[] }
    >();
    const occurrencesToInsert: Array<{
      symbolId: string;
      path: string;
      line: number;
      col: number;
      role: "definition" | "reference";
      endLine: number | null;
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
          const parsedMeta = parseScipSymbolMeta(occ.symbol, info?.displayName, info?.kind);
          symbolsToInsert.set(occ.symbol, {
            displayName: info?.displayName ?? null,
            documentation: info?.documentation ?? null,
            kind: parsedMeta.kind,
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
          endLine: occ.endLine ?? null,
        });
      }
    }

    const importedAt = new Date().toISOString();

    runInTransaction(this.db, () => {
      this.db
        .prepare("DELETE FROM scip_occurrences WHERE repo_id = ? AND branch = ? AND variant = ?")
        .run(repoId, cleanBranch, cleanVariant);
      this.db
        .prepare("DELETE FROM scip_symbol_terms WHERE repo_id = ? AND branch = ? AND variant = ?")
        .run(repoId, cleanBranch, cleanVariant);
      this.db
        .prepare("DELETE FROM scip_symbols WHERE repo_id = ? AND branch = ? AND variant = ?")
        .run(repoId, cleanBranch, cleanVariant);

      const insertSym = this.db.prepare(
        "INSERT INTO scip_symbols (repo_id, branch, variant, symbol_id, display_name, documentation, kind) VALUES (?, ?, ?, ?, ?, ?, ?)"
      );
      const insertTerm = this.db.prepare(
        "INSERT INTO scip_symbol_terms (term_lower, repo_id, branch, variant, symbol_id) VALUES (?, ?, ?, ?, ?)"
      );
      const insertOcc = this.db.prepare(
        "INSERT INTO scip_occurrences (repo_id, branch, variant, symbol_id, path, line, col, role, end_line) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );

      for (const [symbolId, meta] of symbolsToInsert.entries()) {
        insertSym.run(
          repoId,
          cleanBranch,
          cleanVariant,
          symbolId,
          meta.displayName,
          meta.documentation,
          meta.kind
        );
        const dedupTerms = new Set(meta.terms.map((t) => t.toLowerCase()));
        for (const termLower of dedupTerms) {
          insertTerm.run(termLower, repoId, cleanBranch, cleanVariant, symbolId);
        }
      }

      for (const occ of occurrencesToInsert) {
        insertOcc.run(
          repoId,
          cleanBranch,
          cleanVariant,
          occ.symbolId,
          occ.path,
          occ.line,
          occ.col,
          occ.role,
          occ.endLine
        );
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO scip_repo_branches
           (repo_id, branch, variant, commit_sha, imported_at, symbol_count, occurrence_count)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          repoId,
          cleanBranch,
          cleanVariant,
          commitSha,
          importedAt,
          symbolsToInsert.size,
          occurrencesToInsert.length
        );
    });

    this.invalidateGraphModelCache(repoId);
    checkpointWal(this.db, "TRUNCATE");

    return {
      repoId,
      branch: cleanBranch,
      variant: cleanVariant,
      symbolCount: symbolsToInsert.size,
      occurrenceCount: occurrencesToInsert.length,
    };
  }

  /**
   * Resolves which `(repoId, branch, variant)` tuples in `targetRepos` have SCIP indexes loaded.
   * - When `variant` is specified, only matching variants are included.
   * - When `variant` is omitted, ALL indexed variants for the resolved branch of each repo are included
   *   so callers can compare compilation status across platforms (e.g. qnx vs android vs tbox).
   */
  private resolveCoveredTuples(
    targetRepos: string[],
    branch?: string,
    variant?: string,
    defaultBranches?: Map<string, string>
  ): {
    covered: Array<{ repoId: string; branch: string; variant: string; commitSha: string }>;
    coveredRepos: string[];
    missingRepos: string[];
  } {
    if (targetRepos.length === 0) return { covered: [], coveredRepos: [], missingRepos: [] };

    const placeholders = targetRepos.map(() => "?").join(", ");
    const params: Array<string> = [...targetRepos];
    let where = `repo_id IN (${placeholders})`;
    if (branch) {
      where += " AND branch = ?";
      params.push(branch);
    }
    if (variant) {
      where += " AND variant = ?";
      params.push(normalizeVariant(variant));
    }

    const rows = this.db
      .prepare(
        `SELECT repo_id, branch, variant, commit_sha, imported_at
         FROM scip_repo_branches
         WHERE ${where}
         ORDER BY imported_at DESC`
      )
      .all(...params) as Array<{
      repo_id: string;
      branch: string;
      variant: string;
      commit_sha: string;
      imported_at: string;
    }>;

    const byRepo = new Map<string, Array<{ branch: string; variant: string; commitSha: string }>>();
    for (const r of rows) {
      const list = byRepo.get(r.repo_id) ?? [];
      list.push({ branch: r.branch, variant: r.variant, commitSha: r.commit_sha });
      byRepo.set(r.repo_id, list);
    }

    const covered: Array<{ repoId: string; branch: string; variant: string; commitSha: string }> = [];
    const coveredRepos: string[] = [];
    const missingRepos: string[] = [];

    for (const repoId of targetRepos) {
      const candidates = byRepo.get(repoId);
      if (!candidates || candidates.length === 0) {
        missingRepos.push(repoId);
        continue;
      }
      coveredRepos.push(repoId);
      const preferredBranch = branch ?? defaultBranches?.get(repoId) ?? "main";
      const chosenBranch =
        candidates.find((c) => c.branch === preferredBranch)?.branch ?? candidates[0].branch;

      const matchingVariants = candidates
        .filter((c) => c.branch === chosenBranch)
        .sort((a, b) => a.variant.localeCompare(b.variant));
      for (const mv of matchingVariants) {
        covered.push({
          repoId,
          branch: chosenBranch,
          variant: mv.variant,
          commitSha: mv.commitSha,
        });
      }
    }

    return { covered, coveredRepos, missingRepos };
  }

  /**
   * Queries compiler-accurate symbol definitions and/or references strictly within `targetRepos`,
   * supporting multi-branch + multi-platform SCIP (`qnx` / `android` / `tbox`), platform compilation
   * matrix (`platformMatrix`), AND cross-repo exact SCIP `symbol_id` linkage.
   */
  querySymbol(
    targetRepos: string[],
    symbolQuery: string,
    mode: "definition" | "references" | "all" = "all",
    maxResults = 30,
    options: { branch?: string; variant?: string; defaultBranches?: Map<string, string> } = {}
  ): {
    hits: ScipQueryHit[];
    coveredRepos: string[];
    missingRepos: string[];
    crossRepoSymbols: Array<{
      symbolId: string;
      definedIn: string[];
      referencedIn: string[];
    }>;
    platformMatrix: PlatformVariantSummary[];
  } {
    const { covered, coveredRepos, missingRepos } = this.resolveCoveredTuples(
      targetRepos,
      options.branch,
      options.variant,
      options.defaultBranches
    );
    if (covered.length === 0) {
      return { hits: [], coveredRepos: [], missingRepos, crossRepoSymbols: [], platformMatrix: [] };
    }

    const queryTrimmed = symbolQuery.trim();
    const queryLower = queryTrimmed.toLowerCase();
    const commitByKey = new Map(
      covered.map((c) => [`${c.repoId}\0${c.branch}\0${c.variant}`, c.commitSha])
    );

    const tupleClause = covered.map(() => "(repo_id = ? AND branch = ? AND variant = ?)").join(" OR ");
    const tupleParams = covered.flatMap((c) => [c.repoId, c.branch, c.variant]);

    // Step 1: Resolve matching global SCIP symbol_ids
    let matchedSymbolIds = (
      this.db
        .prepare(
          `SELECT DISTINCT symbol_id
           FROM scip_symbol_terms
           WHERE term_lower = ? AND (${tupleClause})
           LIMIT 50`
        )
        .all(queryLower, ...tupleParams) as Array<{ symbol_id: string }>
    ).map((r) => r.symbol_id);

    if (matchedSymbolIds.length === 0) {
      matchedSymbolIds = (
        this.db
          .prepare(
            `SELECT DISTINCT symbol_id
             FROM scip_symbols
             WHERE (${tupleClause}) AND (symbol_id = ? OR lower(symbol_id) LIKE ?)
             LIMIT 50`
          )
          .all(...tupleParams, queryTrimmed, `%${queryLower}%`) as Array<{ symbol_id: string }>
      ).map((r) => r.symbol_id);
    }

    // Group covered tuples by (repo, branch) so even 0-hit queries can report notCompiledIn variants
    const variantsByRepoBranch = new Map<
      string,
      { repo: string; branch: string; tuples: Array<{ variant: string; commitSha: string }> }
    >();
    for (const c of covered) {
      const k = `${c.repoId}\0${c.branch}`;
      let grp = variantsByRepoBranch.get(k);
      if (!grp) {
        grp = { repo: c.repoId, branch: c.branch, tuples: [] };
        variantsByRepoBranch.set(k, grp);
      }
      grp.tuples.push({ variant: c.variant, commitSha: c.commitSha });
    }

    if (matchedSymbolIds.length === 0) {
      const emptyMatrix: PlatformVariantSummary[] = [...variantsByRepoBranch.values()]
        .filter((g) => g.tuples.length > 1 || g.tuples.some((t) => t.variant !== DEFAULT_SCIP_VARIANT))
        .map((g) => ({
          repo: g.repo,
          branch: g.branch,
          indexedVariants: g.tuples.map((t) => t.variant),
          compiledIn: [],
          notCompiledIn: g.tuples.map((t) => t.variant),
        }));
      return {
        hits: [],
        coveredRepos,
        missingRepos,
        crossRepoSymbols: [],
        platformMatrix: emptyMatrix,
      };
    }

    const symPlaceholders = matchedSymbolIds.map(() => "?").join(", ");
    const roleClause =
      mode === "definition"
        ? "AND o.role = 'definition'"
        : mode === "references"
          ? "AND o.role = 'reference'"
          : "";
    const tupleClauseAliased = covered
      .map(() => "(o.repo_id = ? AND o.branch = ? AND o.variant = ?)")
      .join(" OR ");

    // Step 2: Fetch occurrences across all covered authorized (repo, branch, variant) tuples
    const occRows = this.db
      .prepare(
        `SELECT o.repo_id, o.branch, o.variant, o.symbol_id, o.path, o.line, o.col, o.role,
                s.display_name, s.documentation
         FROM scip_occurrences o
         LEFT JOIN scip_symbols s
           ON s.repo_id = o.repo_id AND s.branch = o.branch AND s.variant = o.variant AND s.symbol_id = o.symbol_id
         WHERE o.symbol_id IN (${symPlaceholders})
           AND (${tupleClauseAliased})
           ${roleClause}
         ORDER BY CASE WHEN o.role = 'definition' THEN 0 ELSE 1 END,
                  o.repo_id ASC, o.variant ASC, o.path ASC, o.line ASC
         LIMIT ?`
      )
      .all(...matchedSymbolIds, ...tupleParams, maxResults) as Array<{
      repo_id: string;
      branch: string;
      variant: string;
      symbol_id: string;
      path: string;
      line: number;
      col: number;
      role: "definition" | "reference";
      display_name: string | null;
      documentation: string | null;
    }>;

    // Step 3: Fetch all occurrences (definition + reference) for platformMatrix & crossRepoSymbols
    const allMatchRows = this.db
      .prepare(
        `SELECT repo_id, branch, variant, symbol_id, path, line, role
         FROM scip_occurrences
         WHERE symbol_id IN (${symPlaceholders})
           AND (${tupleClause})`
      )
      .all(...matchedSymbolIds, ...tupleParams) as Array<{
      repo_id: string;
      branch: string;
      variant: string;
      symbol_id: string;
      path: string;
      line: number;
      role: "definition" | "reference";
    }>;

    // Cross-repo exact symbol linkage
    const linkageMap = new Map<string, { defs: Set<string>; refs: Set<string> }>();
    // Per-(repo, branch, variant) compilation status
    const variantHitMap = new Map<string, { defs: Set<string>; refCount: number }>();

    for (const row of allMatchRows) {
      let link = linkageMap.get(row.symbol_id);
      if (!link) {
        link = { defs: new Set(), refs: new Set() };
        linkageMap.set(row.symbol_id, link);
      }
      if (row.role === "definition") link.defs.add(row.repo_id);
      else link.refs.add(row.repo_id);

      const vk = `${row.repo_id}\0${row.branch}\0${row.variant}`;
      let vh = variantHitMap.get(vk);
      if (!vh) {
        vh = { defs: new Set(), refCount: 0 };
        variantHitMap.set(vk, vh);
      }
      if (row.role === "definition") vh.defs.add(`${row.path}#L${row.line}`);
      else vh.refCount += 1;
    }

    const crossRepoSymbols = [...linkageMap.entries()]
      .filter(([, v]) => new Set([...v.defs, ...v.refs]).size > 1)
      .map(([symbolId, v]) => ({
        symbolId,
        definedIn: [...v.defs].sort(),
        referencedIn: [...v.refs].sort(),
      }));

    // Build platformMatrix for repos with named/multiple build variants (e.g. qnx / android / tbox)
    const platformMatrix: PlatformVariantSummary[] = [];
    for (const g of variantsByRepoBranch.values()) {
      const hasPlatformVariants =
        g.tuples.length > 1 || g.tuples.some((t) => t.variant !== DEFAULT_SCIP_VARIANT);
      if (!hasPlatformVariants) continue;

      const compiledIn: PlatformVariantSummary["compiledIn"] = [];
      const notCompiledIn: string[] = [];

      for (const t of g.tuples) {
        const vh = variantHitMap.get(`${g.repo}\0${g.branch}\0${t.variant}`);
        if (vh && (vh.defs.size > 0 || vh.refCount > 0)) {
          compiledIn.push({
            variant: t.variant,
            commitSha: t.commitSha,
            definitions: [...vh.defs].sort(),
            referenceCount: vh.refCount,
          });
        } else {
          notCompiledIn.push(t.variant);
        }
      }

      platformMatrix.push({
        repo: g.repo,
        branch: g.branch,
        indexedVariants: g.tuples.map((t) => t.variant),
        compiledIn,
        notCompiledIn,
      });
    }

    const hits: ScipQueryHit[] = occRows.map((row) => {
      const sha = commitByKey.get(`${row.repo_id}\0${row.branch}\0${row.variant}`) ?? "unknown";
      const branchLabel =
        row.variant !== DEFAULT_SCIP_VARIANT ? `${row.branch}[${row.variant}]` : row.branch;
      return {
        repo: row.repo_id,
        branch: row.branch,
        variant: row.variant,
        commitSha: sha,
        path: row.path,
        line: row.line,
        column: row.col,
        role: row.role,
        symbolId: row.symbol_id,
        displayName: row.display_name ?? undefined,
        documentation: row.documentation ?? undefined,
        citation: formatCitation(row.repo_id, sha, row.path, row.line, undefined, branchLabel),
        source: "scip",
      };
    });

    return { hits, coveredRepos, missingRepos, crossRepoSymbols, platformMatrix };
  }

  private invalidateGraphModelCache(repoId: string): void {
    const prefix = `${repoId}\0`;
    for (const key of this.graphModelCache.keys()) {
      if (key.startsWith(prefix)) this.graphModelCache.delete(key);
    }
  }

  private resolveGraphVariant(
    repoId: string,
    branch: string,
    requestedVariant?: string
  ): { variant: string; commitSha: string; importedAt: string; availableVariants: string[] } | undefined {
    const rows = this.db
      .prepare(
        `SELECT variant, commit_sha, imported_at
         FROM scip_repo_branches
         WHERE repo_id = ? AND branch = ?
         ORDER BY variant ASC`
      )
      .all(repoId, branch) as Array<{ variant: string; commit_sha: string; imported_at: string }>;

    if (rows.length === 0) return undefined;
    const availableVariants = rows.map((r) => r.variant);
    const cleanReq = requestedVariant?.trim();
    const chosen =
      (cleanReq ? rows.find((r) => r.variant === cleanReq) : undefined) ??
      rows.find((r) => r.variant !== DEFAULT_SCIP_VARIANT) ??
      rows[0];
    return {
      variant: chosen.variant,
      commitSha: chosen.commit_sha,
      importedAt: chosen.imported_at,
      availableVariants,
    };
  }

  private getOrBuildGraphModel(
    repoId: string,
    branch: string,
    requestedVariant?: string
  ): ScipGraphModel | undefined {
    const resolved = this.resolveGraphVariant(repoId, branch, requestedVariant);
    if (!resolved) return undefined;

    const cacheKey = `${repoId}\0${branch}\0${resolved.variant}\0${resolved.importedAt}`;
    const cached = this.graphModelCache.get(cacheKey);
    if (cached) {
      // Refresh LRU recency so frequently viewed repo graphs are retained
      this.graphModelCache.delete(cacheKey);
      this.graphModelCache.set(cacheKey, cached);
      return cached;
    }

    const symRows = this.db
      .prepare(
        `SELECT symbol_id, display_name, documentation, kind
         FROM scip_symbols
         WHERE repo_id = ? AND branch = ? AND variant = ?`
      )
      .all(repoId, branch, resolved.variant) as Array<{
      symbol_id: string;
      display_name: string | null;
      documentation: string | null;
      kind: string | null;
    }>;

    const metaMap = new Map<
      string,
      ScipParsedSymbolMeta & { documentation?: string }
    >();
    for (const r of symRows) {
      const parsed = parseScipSymbolMeta(r.symbol_id, r.display_name ?? undefined);
      const kind = (r.kind as ScipParsedSymbolMeta["kind"] | null) || parsed.kind;
      metaMap.set(r.symbol_id, {
        ...parsed,
        kind,
        isCallable: kind === "method" || kind === "function",
        documentation: r.documentation ?? undefined,
      });
    }

    const occRows = this.db
      .prepare(
        `SELECT symbol_id, path, line, col, role, end_line
         FROM scip_occurrences
         WHERE repo_id = ? AND branch = ? AND variant = ?
         ORDER BY path ASC, line ASC, col ASC`
      )
      .all(repoId, branch, resolved.variant) as Array<{
      symbol_id: string;
      path: string;
      line: number;
      col: number;
      role: "definition" | "reference";
      end_line: number | null;
    }>;

    const getMeta = (symbolId: string): ScipParsedSymbolMeta & { documentation?: string } => {
      let m = metaMap.get(symbolId);
      if (!m) {
        m = parseScipSymbolMeta(symbolId);
        metaMap.set(symbolId, m);
      }
      return m;
    };

    const isSourceImplFile = (p: string): boolean => {
      const ext = path.extname(p).toLowerCase();
      return [".cpp", ".cc", ".cxx", ".c", ".java", ".ts", ".tsx", ".js", ".go", ".py", ".kt", ".rs"].includes(ext);
    };

    // Group occurrences by file to infer enclosing callable bodies & exact compiler-resolved edges
    const byFile = new Map<string, typeof occRows>();
    const defFilesBySymbol = new Map<string, Set<string>>();
    const callableDefsBySymbol = new Map<
      string,
      Array<{ path: string; line: number; endLine: number | null; hasExplicitEnd: boolean; outCount: number }>
    >();

    for (const occ of occRows) {
      let list = byFile.get(occ.path);
      if (!list) {
        list = [];
        byFile.set(occ.path, list);
      }
      list.push(occ);

      if (occ.role === "definition") {
        let fset = defFilesBySymbol.get(occ.symbol_id);
        if (!fset) {
          fset = new Set();
          defFilesBySymbol.set(occ.symbol_id, fset);
        }
        fset.add(occ.path);

        const m = getMeta(occ.symbol_id);
        if (m.isCallable) {
          let dlist = callableDefsBySymbol.get(occ.symbol_id);
          if (!dlist) {
            dlist = [];
            callableDefsBySymbol.set(occ.symbol_id, dlist);
          }
          dlist.push({
            path: occ.path,
            line: occ.line,
            endLine: occ.end_line,
            hasExplicitEnd: occ.end_line !== null && occ.end_line > occ.line,
            outCount: 0,
          });
        }
      }
    }

    const callEdges: ScipCallEdge[] = [];
    const seenEdgeKeys = new Set<string>();
    const fileDepCounts = new Map<string, number>();
    const fileSymbolCounts = new Map<string, number>();
    const defOutCounts = new Map<string, number>(); // `${symbolId}\0${path}\0${line}` -> count

    for (const [filePath, fileOccs] of byFile.entries()) {
      const callableSpans: Array<{
        symbolId: string;
        startLine: number;
        endLine: number;
        explicit: boolean;
      }> = [];

      let defCountInFile = 0;
      for (const occ of fileOccs) {
        if (occ.role === "definition") {
          defCountInFile += 1;
          const m = getMeta(occ.symbol_id);
          if (m.isCallable) {
            callableSpans.push({
              symbolId: occ.symbol_id,
              startLine: occ.line,
              endLine: occ.end_line && occ.end_line >= occ.line ? occ.end_line : -1,
              explicit: occ.end_line !== null && occ.end_line > occ.line,
            });
          }
        }
      }
      fileSymbolCounts.set(filePath, defCountInFile);

      // Compute upper line bounds for definitions lacking explicit SCIP enclosing_range
      for (let i = 0; i < callableSpans.length; i++) {
        if (callableSpans[i].endLine < 0) {
          const next = callableSpans[i + 1];
          const maxHeuristicSpan = isSourceImplFile(filePath) ? 260 : 40;
          callableSpans[i].endLine = next
            ? Math.min(next.startLine - 1, callableSpans[i].startLine + maxHeuristicSpan)
            : callableSpans[i].startLine + maxHeuristicSpan;
          if (callableSpans[i].endLine < callableSpans[i].startLine) {
            callableSpans[i].endLine = callableSpans[i].startLine;
          }
        }
      }

      // Walk reference occurrences in this file
      for (const occ of fileOccs) {
        if (occ.role !== "reference") continue;

        // 1. Compiler-exact file dependency edges (any referenced symbol defined in another file)
        const targetFiles = defFilesBySymbol.get(occ.symbol_id);
        if (targetFiles) {
          for (const targetFile of targetFiles) {
            if (targetFile !== filePath) {
              const dk = `${filePath}\0${targetFile}`;
              fileDepCounts.set(dk, (fileDepCounts.get(dk) ?? 0) + 1);
            }
          }
        }

        // 2. Compiler-exact function/method call edges
        const calleeMeta = getMeta(occ.symbol_id);
        const isTargetCallable = calleeMeta.isCallable || callableDefsBySymbol.has(occ.symbol_id);
        if (!isTargetCallable || callableSpans.length === 0) continue;

        // Find innermost enclosing callable span containing occ.line
        let caller: (typeof callableSpans)[number] | undefined;
        let bestSpanWidth = Number.MAX_SAFE_INTEGER;
        for (let i = callableSpans.length - 1; i >= 0; i--) {
          const sp = callableSpans[i];
          if (sp.startLine > occ.line) continue;
          if (occ.line <= sp.endLine) {
            const width = sp.endLine - sp.startLine;
            if (width < bestSpanWidth || (width === bestSpanWidth && sp.explicit && !caller?.explicit)) {
              caller = sp;
              bestSpanWidth = width;
            }
          }
          // Once startLine is far above occ.line and not explicit, we can stop scanning earlier spans
          if (!sp.explicit && occ.line - sp.startLine > 300) break;
        }

        if (!caller || caller.symbolId === occ.symbol_id) continue;
        const edgeKey = `${caller.symbolId}\0${occ.symbol_id}\0${occ.line}`;
        if (seenEdgeKeys.has(edgeKey)) continue;
        seenEdgeKeys.add(edgeKey);

        const defKey = `${caller.symbolId}\0${filePath}\0${caller.startLine}`;
        defOutCounts.set(defKey, (defOutCounts.get(defKey) ?? 0) + 1);

        callEdges.push({
          callerId: caller.symbolId,
          calleeId: occ.symbol_id,
          callerPath: filePath,
          callerLine: caller.startLine,
          callLine: occ.line,
          resolved: callableDefsBySymbol.has(occ.symbol_id),
        });
      }
    }

    // Pick best canonical definition per callable symbol (prefer impl file with outgoing calls / body)
    const nodesById = new Map<string, ScipCallableNode>();
    for (const [symbolId, defs] of callableDefsBySymbol.entries()) {
      const m = getMeta(symbolId);
      const rankedDefs = [...defs].sort((a, b) => {
        const outA = defOutCounts.get(`${symbolId}\0${a.path}\0${a.line}`) ?? 0;
        const outB = defOutCounts.get(`${symbolId}\0${b.path}\0${b.line}`) ?? 0;
        if (outA !== outB) return outB - outA;
        if (a.hasExplicitEnd !== b.hasExplicitEnd) return a.hasExplicitEnd ? -1 : 1;
        const implA = isSourceImplFile(a.path) ? 1 : 0;
        const implB = isSourceImplFile(b.path) ? 1 : 0;
        if (implA !== implB) return implB - implA;
        return a.path.localeCompare(b.path) || a.line - b.line;
      });
      const primary = rankedDefs[0];
      nodesById.set(symbolId, {
        id: symbolId,
        name: m.name,
        qualifiedName: m.qualifiedName,
        kind: m.kind,
        path: primary.path,
        line: primary.line,
        container: m.container,
        documentation: m.documentation,
        inDegree: 0,
        outDegree: 0,
      });
    }

    // Compute in/out degree across resolved internal edges (and external edges for callers)
    const dedupPairCounts = new Map<string, number>();
    for (const e of callEdges) {
      const pairKey = `${e.callerId}\0${e.calleeId}`;
      if (dedupPairCounts.has(pairKey)) {
        dedupPairCounts.set(pairKey, dedupPairCounts.get(pairKey)! + 1);
        continue;
      }
      dedupPairCounts.set(pairKey, 1);
      const callerNode = nodesById.get(e.callerId);
      if (callerNode) callerNode.outDegree += 1;
      const calleeNode = nodesById.get(e.calleeId);
      if (calleeNode) calleeNode.inDegree += 1;
    }

    const model: ScipGraphModel = {
      repoId,
      branch,
      variant: resolved.variant,
      availableVariants: resolved.availableVariants,
      commitSha: resolved.commitSha,
      totalFiles: byFile.size,
      totalSymbols: symRows.length,
      nodesById,
      callEdges,
      fileDepCounts,
      fileSymbolCounts,
      getMeta,
    };

    if (this.graphModelCache.size >= 20) {
      const oldest = this.graphModelCache.keys().next().value;
      if (oldest) this.graphModelCache.delete(oldest);
    }
    this.graphModelCache.set(cacheKey, model);
    return model;
  }

  /**
   * Builds an interactive L2 compiler-exact Knowledge Graph (Call Graph or File Dependency Graph)
   * directly from uploaded SCIP occurrences for `(repoId, branch, variant)`.
   */
  getBranchGraph(
    repoId: string,
    branch: string,
    options: { focusSymbol?: string; maxNodes?: number; mode?: "call" | "file"; variant?: string } = {}
  ): BranchGraphResult | undefined {
    const model = this.getOrBuildGraphModel(repoId, branch, options.variant);
    if (!model) return undefined;

    const mode = options.mode ?? "call";
    const maxNodes = Math.max(10, Math.min(options.maxNodes ?? 60, 120));
    const focus = options.focusSymbol?.trim();
    const allNodes = [...model.nodesById.values()];

    const topHubs = [...allNodes]
      .sort((a, b) => b.inDegree + b.outDegree - (a.inDegree + a.outDegree) || a.name.localeCompare(b.name))
      .slice(0, 15)
      .map((n) => ({
        id: n.id,
        name: n.name,
        qualifiedName: n.qualifiedName,
        kind: n.kind,
        path: n.path,
        line: n.line,
        inDegree: n.inDegree,
        outDegree: n.outDegree,
      }));

    const symbolsList = [...allNodes]
      .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line)
      .slice(0, 400)
      .map((n) => ({
        id: n.id,
        name: n.name,
        qualifiedName: n.qualifiedName,
        kind: n.kind,
        path: n.path,
        line: n.line,
      }));

    if (mode === "file") {
      const fileIn = new Map<string, number>();
      const fileOut = new Map<string, number>();
      for (const [key, weight] of model.fileDepCounts.entries()) {
        const [src, dst] = key.split("\0");
        fileOut.set(src, (fileOut.get(src) ?? 0) + weight);
        fileIn.set(dst, (fileIn.get(dst) ?? 0) + weight);
      }

      const fileList = [...model.fileSymbolCounts.keys()].sort((a, b) => {
        const da = (fileIn.get(a) ?? 0) + (fileOut.get(a) ?? 0);
        const db = (fileIn.get(b) ?? 0) + (fileOut.get(b) ?? 0);
        return db - da || a.localeCompare(b);
      });
      const focusLower = focus?.toLowerCase();
      const filtered = focusLower
        ? fileList.filter((f) => f.toLowerCase().includes(focusLower))
        : fileList;
      const chosenFiles = new Set((filtered.length > 0 ? filtered : fileList).slice(0, maxNodes));

      const edges: BranchGraphEdge[] = [];
      for (const [key, weight] of model.fileDepCounts.entries()) {
        const [src, dst] = key.split("\0");
        if (chosenFiles.has(src) && chosenFiles.has(dst)) {
          edges.push({
            source: `file:${src}`,
            target: `file:${dst}`,
            weight,
            kind: "file_dep",
            label: `${weight} 处精准引用`,
          });
        }
      }

      const nodes: BranchGraphNode[] = [...chosenFiles].map((f) => ({
        id: `file:${f}`,
        label: path.posix.basename(f),
        qualifiedName: f,
        kind: "file",
        path: f,
        line: 1,
        signature: `${model.fileSymbolCounts.get(f) ?? 0} 个 SCIP 符号`,
        inDegree: fileIn.get(f) ?? 0,
        outDegree: fileOut.get(f) ?? 0,
        isFocus: Boolean(focusLower && f.toLowerCase().includes(focusLower)),
      }));

      return {
        repo: repoId,
        branch,
        headSha: model.commitSha,
        mode: "file",
        source: "scip",
        variant: model.variant,
        availableVariants: model.availableVariants,
        hasScip: true,
        focusSymbol: focus,
        stats: {
          totalFiles: model.totalFiles,
          totalSymbols: model.totalSymbols,
          totalEdges: model.fileDepCounts.size,
          shownNodes: nodes.length,
          shownEdges: edges.length,
        },
        nodes,
        edges,
        topHubs,
        symbols: symbolsList,
      };
    }

    // Call Graph mode
    const selectedIds = new Set<string>();
    const focusIds = new Set<string>();
    const edgeAgg = new Map<string, BranchGraphEdge>();
    const externalNodes = new Map<string, BranchGraphNode>();

    const addEdge = (source: string, target: string, callLine: number) => {
      if (source === target) return;
      const k = `${source}->${target}`;
      const existing = edgeAgg.get(k);
      if (existing) {
        existing.weight += 1;
      } else {
        edgeAgg.set(k, { source, target, callLine, weight: 1, kind: "call" });
      }
    };

    const ensureExternal = (calleeId: string, fallbackPath: string, callLine: number): string | null => {
      if (externalNodes.has(calleeId)) return calleeId;
      if (selectedIds.size + externalNodes.size >= maxNodes || externalNodes.size >= 12) return null;
      const m = model.getMeta(calleeId);
      externalNodes.set(calleeId, {
        id: calleeId,
        label: m.name,
        qualifiedName: `${m.qualifiedName} (外部 / SDK)`,
        kind: "external",
        path: fallbackPath,
        line: callLine,
        symbolId: calleeId,
        documentation: m.documentation,
        inDegree: 0,
        outDegree: 0,
        isExternal: true,
      });
      return calleeId;
    };

    if (focus) {
      const q = focus.toLowerCase();
      for (const n of allNodes) {
        if (
          n.id.toLowerCase() === q ||
          n.name.toLowerCase() === q ||
          n.qualifiedName.toLowerCase() === q ||
          n.qualifiedName.toLowerCase().endsWith(`::${q}`) ||
          n.qualifiedName.toLowerCase().endsWith(`.${q}`) ||
          n.name.toLowerCase().includes(q)
        ) {
          focusIds.add(n.id);
          selectedIds.add(n.id);
          if (focusIds.size >= 6) break;
        }
      }

      for (const e of model.callEdges) {
        if (selectedIds.size + externalNodes.size >= maxNodes) break;
        const isCallerFocus = focusIds.has(e.callerId);
        const isCalleeFocus = focusIds.has(e.calleeId);
        if (!isCallerFocus && !isCalleeFocus) continue;

        if (isCallerFocus) {
          if (model.nodesById.has(e.calleeId)) {
            selectedIds.add(e.calleeId);
            addEdge(e.callerId, e.calleeId, e.callLine);
          } else {
            const extId = ensureExternal(e.calleeId, e.callerPath, e.callLine);
            if (extId) {
              externalNodes.get(extId)!.inDegree += 1;
              addEdge(e.callerId, extId, e.callLine);
            }
          }
        } else if (isCalleeFocus && model.nodesById.has(e.callerId)) {
          selectedIds.add(e.callerId);
          addEdge(e.callerId, e.calleeId, e.callLine);
        }
      }
    } else {
      const ranked = [...allNodes].sort(
        (a, b) => b.inDegree + b.outDegree - (a.inDegree + a.outDegree) || a.name.localeCompare(b.name)
      );
      const nameCounts = new Map<string, number>();
      const trySelect = (nodeId: string, maxPerName = 2): boolean => {
        if (selectedIds.has(nodeId) || selectedIds.size >= maxNodes) return false;
        const n = model.nodesById.get(nodeId);
        if (!n) return false;
        const cnt = nameCounts.get(n.name) ?? 0;
        if (cnt >= maxPerName) return false;
        nameCounts.set(n.name, cnt + 1);
        selectedIds.add(nodeId);
        return true;
      };

      const seedBudget = Math.max(4, Math.floor(maxNodes * 0.35));
      for (const n of ranked) {
        if (selectedIds.size >= seedBudget) break;
        if (n.inDegree + n.outDegree === 0 && selectedIds.size > 0) break;
        trySelect(n.id, 2);
      }

      // Expand 1-hop internal callers & callees around seed hubs
      for (const e of model.callEdges) {
        if (selectedIds.size >= maxNodes) break;
        if (selectedIds.has(e.callerId) && model.nodesById.has(e.calleeId)) {
          trySelect(e.calleeId, 2);
        } else if (selectedIds.has(e.calleeId) && model.nodesById.has(e.callerId)) {
          trySelect(e.callerId, 2);
        }
      }

      for (const n of ranked) {
        if (selectedIds.size >= maxNodes) break;
        trySelect(n.id, 2);
      }

      for (const e of model.callEdges) {
        if (selectedIds.has(e.callerId) && selectedIds.has(e.calleeId)) {
          addEdge(e.callerId, e.calleeId, e.callLine);
        }
      }

      // If internal call edges are sparse, include compiler-resolved external/SDK calls
      if (edgeAgg.size < 6) {
        for (const e of model.callEdges) {
          if (!selectedIds.has(e.callerId) || model.nodesById.has(e.calleeId)) continue;
          const extId = ensureExternal(e.calleeId, e.callerPath, e.callLine);
          if (extId) {
            externalNodes.get(extId)!.inDegree += 1;
            addEdge(e.callerId, extId, e.callLine);
          }
        }
      }
    }

    const nodes: BranchGraphNode[] = [];
    for (const id of selectedIds) {
      const n = model.nodesById.get(id);
      if (!n) continue;
      nodes.push({
        id: n.id,
        label: n.name,
        qualifiedName: n.qualifiedName,
        kind: n.kind,
        path: n.path,
        line: n.line,
        container: n.container,
        signature: n.documentation?.split(/\r?\n/)[0]?.slice(0, 140) || n.qualifiedName,
        symbolId: n.id,
        documentation: n.documentation,
        inDegree: n.inDegree,
        outDegree: n.outDegree,
        isFocus: focusIds.has(n.id),
      });
    }
    for (const ext of externalNodes.values()) {
      nodes.push(ext);
    }

    const edges = [...edgeAgg.values()].slice(0, 240);

    return {
      repo: repoId,
      branch,
      headSha: model.commitSha,
      mode: "call",
      source: "scip",
      variant: model.variant,
      availableVariants: model.availableVariants,
      hasScip: true,
      focusSymbol: focus,
      stats: {
        totalFiles: model.totalFiles,
        totalSymbols: allNodes.length,
        totalEdges: model.callEdges.length,
        shownNodes: nodes.length,
        shownEdges: edges.length,
      },
      nodes,
      edges,
      topHubs,
      symbols: symbolsList,
    };
  }

  /**
   * Queries compiler-exact L2 SCIP callers & callees for a symbol (powers MCP `get_call_graph`).
   */
  queryCallGraph(
    repoId: string,
    branch: string,
    symbol: string,
    direction: "callers" | "callees" | "both" = "both",
    maxResults = 40,
    requestedVariant?: string
  ): CallGraphQueryResult | undefined {
    const model = this.getOrBuildGraphModel(repoId, branch, requestedVariant);
    if (!model) return undefined;

    const q = symbol.trim().toLowerCase();
    const matched: ScipCallableNode[] = [];
    for (const n of model.nodesById.values()) {
      if (
        n.id.toLowerCase() === q ||
        n.name.toLowerCase() === q ||
        n.qualifiedName.toLowerCase() === q ||
        n.qualifiedName.toLowerCase().endsWith(`::${q}`) ||
        n.qualifiedName.toLowerCase().endsWith(`.${q}`)
      ) {
        matched.push(n);
        if (matched.length >= 20) break;
      }
    }

    const matchedIds = new Set(matched.map((n) => n.id));
    const branchLabel =
      model.variant !== DEFAULT_SCIP_VARIANT ? `${branch}[${model.variant}]` : branch;

    const matchedNodes = matched.map((n) => ({
      id: n.id,
      name: n.name,
      qualifiedName: n.qualifiedName,
      kind: (n.kind === "method" || n.kind === "function" ? n.kind : "function") as CallGraphNode["kind"],
      path: n.path,
      line: n.line,
      container: n.container,
      signature: n.documentation?.split(/\r?\n/)[0]?.slice(0, 160) || n.qualifiedName,
      dependencies: [],
      citation: formatCitation(repoId, model.commitSha, n.path, n.line, undefined, branchLabel),
    }));

    const callers: CallGraphQueryResult["callers"] = [];
    const callees: CallGraphQueryResult["callees"] = [];

    if (direction === "callers" || direction === "both") {
      for (const e of model.callEdges) {
        if (callers.length >= maxResults) break;
        const calleeMeta = model.getMeta(e.calleeId);
        const isMatch =
          matchedIds.has(e.calleeId) ||
          calleeMeta.name.toLowerCase() === q ||
          calleeMeta.qualifiedName.toLowerCase() === q;
        if (!isMatch) continue;
        const callerNode = model.nodesById.get(e.callerId);
        const callerMeta = callerNode ?? model.getMeta(e.callerId);
        callers.push({
          callerName: callerMeta.qualifiedName,
          callerPath: e.callerPath,
          callerLine: e.callerLine,
          callLine: e.callLine,
          calleeName: calleeMeta.qualifiedName,
          citation: formatCitation(repoId, model.commitSha, e.callerPath, e.callLine, undefined, branchLabel),
        });
      }
    }

    if (direction === "callees" || direction === "both") {
      for (const e of model.callEdges) {
        if (callees.length >= maxResults) break;
        if (!matchedIds.has(e.callerId)) continue;
        const callerNode = model.nodesById.get(e.callerId);
        const calleeNode = model.nodesById.get(e.calleeId);
        const calleeMeta = calleeNode ?? model.getMeta(e.calleeId);
        callees.push({
          callerName: callerNode?.qualifiedName ?? e.callerId,
          calleeName: calleeMeta.qualifiedName,
          calleePath: calleeNode?.path,
          calleeLine: calleeNode?.line,
          callLine: e.callLine,
          resolved: Boolean(calleeNode),
          citation: calleeNode
            ? formatCitation(repoId, model.commitSha, calleeNode.path, calleeNode.line, undefined, branchLabel)
            : formatCitation(repoId, model.commitSha, e.callerPath, e.callLine, undefined, branchLabel),
        });
      }
    }

    if (matchedNodes.length === 0 && callers.length === 0 && callees.length === 0) {
      return undefined;
    }

    return {
      repo: repoId,
      branch,
      commitSha: model.commitSha,
      symbol,
      source: "scip",
      variant: model.variant,
      availableVariants: model.availableVariants,
      matchedNodes,
      callers,
      callees,
    };
  }
}

interface ScipCallableNode {
  id: string;
  name: string;
  qualifiedName: string;
  kind: ScipParsedSymbolMeta["kind"];
  path: string;
  line: number;
  container?: string;
  documentation?: string;
  inDegree: number;
  outDegree: number;
}

interface ScipCallEdge {
  callerId: string;
  calleeId: string;
  callerPath: string;
  callerLine: number;
  callLine: number;
  resolved: boolean;
}

interface ScipGraphModel {
  repoId: string;
  branch: string;
  variant: string;
  availableVariants: string[];
  commitSha: string;
  totalFiles: number;
  totalSymbols: number;
  nodesById: Map<string, ScipCallableNode>;
  callEdges: ScipCallEdge[];
  fileDepCounts: Map<string, number>;
  fileSymbolCounts: Map<string, number>;
  getMeta: (symbolId: string) => ScipParsedSymbolMeta & { documentation?: string };
}
