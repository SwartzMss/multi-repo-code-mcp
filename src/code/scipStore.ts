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
      return;
    }

    this.createLatestTables();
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
        role TEXT NOT NULL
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
    this.db.close();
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
        "INSERT INTO scip_symbols (repo_id, branch, variant, symbol_id, display_name, documentation) VALUES (?, ?, ?, ?, ?, ?)"
      );
      const insertTerm = this.db.prepare(
        "INSERT INTO scip_symbol_terms (term_lower, repo_id, branch, variant, symbol_id) VALUES (?, ?, ?, ?, ?)"
      );
      const insertOcc = this.db.prepare(
        "INSERT INTO scip_occurrences (repo_id, branch, variant, symbol_id, path, line, col, role) VALUES (?, ?, ?, ?, ?, ?, ?, ?)"
      );

      for (const [symbolId, meta] of symbolsToInsert.entries()) {
        insertSym.run(repoId, cleanBranch, cleanVariant, symbolId, meta.displayName, meta.documentation);
        const dedupTerms = new Set(meta.terms.map((t) => t.toLowerCase()));
        for (const termLower of dedupTerms) {
          insertTerm.run(termLower, repoId, cleanBranch, cleanVariant, symbolId);
        }
      }

      for (const occ of occurrencesToInsert) {
        insertOcc.run(repoId, cleanBranch, cleanVariant, occ.symbolId, occ.path, occ.line, occ.col, occ.role);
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
}
