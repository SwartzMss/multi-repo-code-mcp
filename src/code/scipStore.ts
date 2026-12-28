import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatCitation, isSensitivePath } from "./fsGuard.js";
import { sanitizeGitRelPath } from "./gitObjects.js";
import {
  decodeScipBinary,
  extractScipSymbolTerms,
  SCIP_ROLE_DEFINITION,
  type ScipIndex,
} from "./scipProto.js";

export interface StoredScipOccurrence {
  path: string;
  line: number;
  col: number;
  role: "definition" | "reference";
}

export interface StoredScipSymbol {
  symbolId: string;
  terms: string[];
  displayName?: string;
  documentation?: string;
  definitions: StoredScipOccurrence[];
  references: StoredScipOccurrence[];
}

interface PersistedRepoScip {
  repoId: string;
  commitSha: string;
  importedAt: string;
  symbols: StoredScipSymbol[];
}

export interface ScipQueryHit {
  repo: string;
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

function repoFileName(repoId: string): string {
  const hash = crypto.createHash("sha256").update(repoId).digest("hex").slice(0, 8);
  const safe = repoId.replace(/[^A-Za-z0-9._-]/g, "__");
  return `${safe}__${hash}.scip.json`;
}

/**
 * Persistent L2 compiler-accurate symbol index backed by CI-generated SCIP files
 * (`scip-java` for Java, `scip-clang` for C++).
 *
 * - Keeps an in-memory inverted index by lowercase symbol term for sub-millisecond queries.
 * - Repositories without an imported SCIP index smoothly fall back to L1 search.
 */
export class ScipIndexStore {
  private readonly scipDir: string;
  private readonly repos = new Map<
    string,
    {
      commitSha: string;
      importedAt: string;
      symbolsById: Map<string, StoredScipSymbol>;
      termIndex: Map<string, StoredScipSymbol[]>;
    }
  >();

  constructor(scipDir: string) {
    this.scipDir = path.resolve(scipDir);
    this.loadExistingFromDisk();
  }

  hasIndex(repoId: string): boolean {
    return this.repos.has(repoId);
  }

  removeRepo(repoId: string): void {
    this.repos.delete(repoId);
    const file = path.join(this.scipDir, repoFileName(repoId));
    if (fs.existsSync(file)) {
      fs.rmSync(file, { force: true });
    }
  }

  listIndexedRepos(): Array<{ repoId: string; commitSha: string; symbolCount: number; importedAt: string }> {
    const out: Array<{ repoId: string; commitSha: string; symbolCount: number; importedAt: string }> = [];
    for (const [repoId, entry] of this.repos.entries()) {
      out.push({
        repoId,
        commitSha: entry.commitSha,
        symbolCount: entry.symbolsById.size,
        importedAt: entry.importedAt,
      });
    }
    return out.sort((a, b) => a.repoId.localeCompare(b.repoId));
  }

  /**
   * Imports a binary `.scip` file (from `scip-java` / `scip-clang`) or pre-decoded JSON
   * into the persistent store and refreshes the in-memory index immediately.
   */
  importScipBuffer(
    repoId: string,
    buffer: Uint8Array,
    commitSha = "unknown"
  ): { repoId: string; symbolCount: number; occurrenceCount: number } {
    const parsed: ScipIndex = decodeScipBinary(buffer);
    const symbolMap = new Map<string, StoredScipSymbol>();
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

    let occurrenceCount = 0;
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
        let entry = symbolMap.get(occ.symbol);
        if (!entry) {
          const terms = extractScipSymbolTerms(occ.symbol, info?.displayName);
          if (terms.length === 0) continue;
          entry = {
            symbolId: occ.symbol,
            terms,
            displayName: info?.displayName,
            documentation: info?.documentation,
            definitions: [],
            references: [],
          };
          symbolMap.set(occ.symbol, entry);
        }

        const isDef = (occ.symbolRoles & SCIP_ROLE_DEFINITION) !== 0;
        const storedOcc: StoredScipOccurrence = {
          path: safePath,
          line: occ.line,
          col: occ.col,
          role: isDef ? "definition" : "reference",
        };
        if (isDef) {
          entry.definitions.push(storedOcc);
        } else {
          entry.references.push(storedOcc);
        }
        occurrenceCount += 1;
      }
    }

    const persisted: PersistedRepoScip = {
      repoId,
      commitSha,
      importedAt: new Date().toISOString(),
      symbols: [...symbolMap.values()],
    };

    fs.mkdirSync(this.scipDir, { recursive: true });
    const targetPath = path.join(this.scipDir, repoFileName(repoId));
    const tmpPath = `${targetPath}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(persisted), "utf8");
    fs.renameSync(tmpPath, targetPath);

    this.loadRepoObject(persisted);

    return {
      repoId,
      symbolCount: persisted.symbols.length,
      occurrenceCount,
    };
  }

  /**
   * Queries compiler-accurate symbol definitions and/or references strictly within `targetRepos`.
   */
  querySymbol(
    targetRepos: string[],
    symbolQuery: string,
    mode: "definition" | "references" | "all" = "all",
    maxResults = 30
  ): { hits: ScipQueryHit[]; coveredRepos: string[]; missingRepos: string[] } {
    const queryLower = symbolQuery.trim().toLowerCase();
    const hits: ScipQueryHit[] = [];
    const coveredRepos: string[] = [];
    const missingRepos: string[] = [];

    for (const repoId of targetRepos) {
      const repoEntry = this.repos.get(repoId);
      if (!repoEntry) {
        missingRepos.push(repoId);
        continue;
      }
      coveredRepos.push(repoId);

      // Exact term match first; fall back to substring match on symbolId
      let matchedSymbols = repoEntry.termIndex.get(queryLower) ?? [];
      if (matchedSymbols.length === 0) {
        matchedSymbols = [];
        for (const sym of repoEntry.symbolsById.values()) {
          if (
            sym.symbolId.toLowerCase().includes(queryLower) ||
            sym.terms.some((t) => t.toLowerCase() === queryLower)
          ) {
            matchedSymbols.push(sym);
          }
        }
      }

      for (const sym of matchedSymbols) {
        const occs: StoredScipOccurrence[] =
          mode === "definition"
            ? sym.definitions
            : mode === "references"
              ? sym.references
              : [...sym.definitions, ...sym.references];

        for (const occ of occs) {
          if (hits.length >= maxResults) {
            return { hits, coveredRepos, missingRepos };
          }
          hits.push({
            repo: repoId,
            commitSha: repoEntry.commitSha,
            path: occ.path,
            line: occ.line,
            column: occ.col,
            role: occ.role,
            symbolId: sym.symbolId,
            displayName: sym.displayName,
            documentation: sym.documentation,
            citation: formatCitation(repoId, repoEntry.commitSha, occ.path, occ.line),
            source: "scip",
          });
        }
      }
    }

    return { hits, coveredRepos, missingRepos };
  }

  private loadExistingFromDisk(): void {
    if (!fs.existsSync(this.scipDir)) return;
    for (const file of fs.readdirSync(this.scipDir)) {
      if (!file.endsWith(".scip.json")) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(this.scipDir, file), "utf8")
        ) as PersistedRepoScip;
        if (parsed.repoId && Array.isArray(parsed.symbols)) {
          this.loadRepoObject(parsed);
        }
      } catch {
        // Skip corrupted files without crashing startup
      }
    }
  }

  private loadRepoObject(data: PersistedRepoScip): void {
    const symbolsById = new Map<string, StoredScipSymbol>();
    const termIndex = new Map<string, StoredScipSymbol[]>();

    for (const sym of data.symbols) {
      symbolsById.set(sym.symbolId, sym);
      for (const term of sym.terms) {
        const key = term.toLowerCase();
        const bucket = termIndex.get(key) ?? [];
        bucket.push(sym);
        termIndex.set(key, bucket);
      }
    }

    this.repos.set(data.repoId, {
      commitSha: data.commitSha,
      importedAt: data.importedAt,
      symbolsById,
      termIndex,
    });
  }
}
