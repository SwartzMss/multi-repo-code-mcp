import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { openWalSqlite, runInTransaction } from "../storage/sqliteDb.js";
import type {
  BranchKnowledgeSummary,
  CallGraphEdge,
  CallGraphNode,
  GitBranchInfo,
} from "../types.js";
import { formatCitation, isSensitivePath, NOISE_DIRS } from "./fsGuard.js";
import {
  hasGitRepo,
  listGitFilesAtRef,
  listGitFilesAtRefAsync,
  readGitFileAtRef,
  readGitFileAtRefAsync,
  resolveGitRef,
  resolveGitRefAsync,
} from "./gitObjects.js";
import { extractSymbolsFromContent } from "./symbols.js";

const INDEXABLE_EXTS = new Set([
  ".java",
  ".h",
  ".hpp",
  ".hh",
  ".hxx",
  ".cpp",
  ".cc",
  ".cxx",
  ".c",
  ".proto",
  ".ts",
  ".tsx",
  ".js",
  ".go",
  ".py",
]);

const CALL_IGNORE = new Set([
  "if",
  "for",
  "while",
  "switch",
  "catch",
  "return",
  "new",
  "throw",
  "sizeof",
  "static_cast",
  "dynamic_cast",
  "reinterpret_cast",
  "const_cast",
  "super",
  "this",
  "assert",
  "synchronized",
  "typeof",
  "delete",
  "alignof",
  "decltype",
]);

const CALL_EXPR_RE = /(?:\b[A-Za-z_]\w*(?:\.|->|::))?([A-Za-z_]\w*)\s*\(/g;
const JAVA_IMPORT_RE = /^\s*import\s+(?:static\s+)?([\w.*]+)\s*;/;
const CPP_INCLUDE_RE = /^\s*#\s*include\s*[<"]([^>"]+)[>"]/;

export interface CallGraphQueryResult {
  repo: string;
  branch: string;
  commitSha: string;
  symbol: string;
  matchedNodes: Array<CallGraphNode & { citation: string }>;
  callers: Array<{
    callerName: string;
    callerPath: string;
    callerLine: number;
    callLine: number;
    calleeName: string;
    citation: string;
  }>;
  callees: Array<{
    callerName: string;
    calleeName: string;
    calleePath?: string;
    calleeLine?: number;
    callLine: number;
    resolved: boolean;
    citation: string;
  }>;
}

function walkLocalSourceFiles(repoRoot: string): string[] {
  const out: string[] = [];
  function walk(dir: string): void {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!NOISE_DIRS.has(entry.name)) walk(full);
        continue;
      }
      const rel = path.relative(repoRoot, full).replace(/\\/g, "/");
      if (isSensitivePath(rel)) continue;
      if (INDEXABLE_EXTS.has(path.extname(rel).toLowerCase())) {
        out.push(rel);
      }
    }
  }
  if (fs.existsSync(repoRoot)) walk(repoRoot);
  return out;
}

function extractFileDependencies(relPath: string, lines: string[]): string[] {
  const ext = path.extname(relPath).toLowerCase();
  const deps = new Set<string>();
  for (const line of lines) {
    if (ext === ".java") {
      const m = JAVA_IMPORT_RE.exec(line);
      if (m) deps.add(m[1]);
    } else if ([".h", ".hpp", ".hh", ".hxx", ".cpp", ".cc", ".cxx", ".c"].includes(ext)) {
      const m = CPP_INCLUDE_RE.exec(line);
      if (m) deps.add(m[1]);
    }
  }
  return [...deps].slice(0, 40);
}

/**
 * Extracts nodes (types/methods/functions) and outgoing call edges from a single source file.
 */
export function extractFileCallGraph(
  relPath: string,
  content: string
): {
  nodes: CallGraphNode[];
  rawEdges: Array<Omit<CallGraphEdge, "calleeId" | "calleePath" | "calleeLine">>;
} {
  const symbols = extractSymbolsFromContent(relPath, content);
  const lines = content.split(/\r?\n/);
  const deps = extractFileDependencies(relPath, lines);

  const nodes: CallGraphNode[] = symbols
    .filter((s) => s.kind !== "package" && s.kind !== "namespace")
    .map((s) => {
      const qualified = s.container ? `${s.container}.${s.name}` : s.name;
      return {
        id: `${relPath}:${s.line}:${qualified}`,
        name: s.name,
        qualifiedName: qualified,
        kind: s.kind,
        path: relPath,
        line: s.line,
        container: s.container,
        signature: s.signature,
        dependencies: deps,
      };
    });

  const callables = nodes
    .filter((n) => n.kind === "method" || n.kind === "function")
    .sort((a, b) => a.line - b.line);

  const rawEdges: Array<Omit<CallGraphEdge, "calleeId" | "calleePath" | "calleeLine">> = [];

  for (let idx = 0; idx < callables.length; idx++) {
    const fn = callables[idx];
    const startIdx = fn.line - 1;
    const nextStartIdx = idx + 1 < callables.length ? callables[idx + 1].line - 1 : lines.length;

    const sigLine = lines[startIdx] ?? "";
    if (sigLine.trim().endsWith(";") && !sigLine.includes("{")) {
      continue;
    }

    let braceDepth = 0;
    let sawOpenBrace = false;
    const seenCallees = new Set<string>();

    for (let li = startIdx; li < Math.min(nextStartIdx, startIdx + 250); li++) {
      const rawLine = lines[li];
      const stripped = rawLine.replace(/\/\/.*$/, "").replace(/"(?:\\.|[^"\\])*"/g, '""');

      let scanText = stripped;
      if (li === startIdx) {
        const fnNameIdx = stripped.indexOf(fn.name);
        const afterName = fnNameIdx >= 0 ? stripped.slice(fnNameIdx + fn.name.length) : stripped;
        const bodyBraceIdx = afterName.indexOf("{");
        scanText = bodyBraceIdx >= 0 ? afterName.slice(bodyBraceIdx + 1) : "";
      }

      const braceScan =
        li === startIdx
          ? stripped.includes("{")
            ? stripped.slice(stripped.indexOf(fn.name) >= 0 ? stripped.indexOf(fn.name) : 0)
            : ""
          : stripped;
      for (const ch of braceScan) {
        if (ch === "{") {
          braceDepth += 1;
          sawOpenBrace = true;
        } else if (ch === "}") {
          braceDepth -= 1;
        }
      }

      if (scanText) {
        CALL_EXPR_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = CALL_EXPR_RE.exec(scanText)) !== null) {
          const calleeName = match[1];
          if (!calleeName || CALL_IGNORE.has(calleeName) || calleeName === fn.name) continue;
          const dedupKey = `${calleeName}@${li + 1}`;
          if (seenCallees.has(dedupKey)) continue;
          seenCallees.add(dedupKey);

          rawEdges.push({
            callerId: fn.id,
            callerName: fn.qualifiedName,
            callerPath: relPath,
            callerLine: fn.line,
            calleeName,
            callLine: li + 1,
            kind: "call",
          });
        }
      }

      if (sawOpenBrace && braceDepth <= 0) break;
    }
  }

  return { nodes, rawEdges };
}

function linkEdges(
  allNodes: CallGraphNode[],
  rawEdges: Array<Omit<CallGraphEdge, "calleeId" | "calleePath" | "calleeLine">>
): CallGraphEdge[] {
  const byShortName = new Map<string, CallGraphNode[]>();
  for (const node of allNodes) {
    const bucket = byShortName.get(node.name) ?? [];
    bucket.push(node);
    byShortName.set(node.name, bucket);
  }
  return rawEdges.map((edge) => {
    const candidates = byShortName.get(edge.calleeName) ?? [];
    const target =
      candidates.find((c) => c.kind === "method" || c.kind === "function") ?? candidates[0];
    return {
      ...edge,
      calleeId: target?.id,
      calleePath: target?.path,
      calleeLine: target?.line,
    };
  });
}

/**
 * Production SQLite (WAL) multi-branch Code Knowledge & Call Graph store.
 *
 * - Zero in-memory JSON bloat across 50+ repos x multiple branches.
 * - Safe concurrent reads from the main MCP server while background Worker threads write snapshots.
 */
export class CallGraphStore {
  readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(graphsDirOrFile: string) {
    this.dbPath = graphsDirOrFile.endsWith(".sqlite")
      ? path.resolve(graphsDirOrFile)
      : path.resolve(graphsDirOrFile, "callgraph.sqlite");
    this.db = openWalSqlite(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS cg_branch_snapshots (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        head_sha TEXT NOT NULL,
        last_commit_date TEXT,
        last_commit_subject TEXT,
        file_count INTEGER NOT NULL,
        symbol_count INTEGER NOT NULL,
        call_edge_count INTEGER NOT NULL,
        indexed_at TEXT NOT NULL,
        PRIMARY KEY (repo_id, branch)
      );

      CREATE TABLE IF NOT EXISTS cg_nodes (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        node_id TEXT NOT NULL,
        name TEXT NOT NULL,
        name_lower TEXT NOT NULL,
        qualified_name TEXT NOT NULL,
        qualified_lower TEXT NOT NULL,
        kind TEXT NOT NULL,
        path TEXT NOT NULL,
        line INTEGER NOT NULL,
        container TEXT,
        signature TEXT NOT NULL,
        dependencies_json TEXT NOT NULL,
        PRIMARY KEY (repo_id, branch, node_id)
      );

      CREATE TABLE IF NOT EXISTS cg_edges (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        caller_id TEXT NOT NULL,
        caller_name TEXT NOT NULL,
        caller_name_lower TEXT NOT NULL,
        caller_path TEXT NOT NULL,
        caller_line INTEGER NOT NULL,
        callee_name TEXT NOT NULL,
        callee_name_lower TEXT NOT NULL,
        callee_id TEXT,
        callee_path TEXT,
        callee_line INTEGER,
        call_line INTEGER NOT NULL,
        kind TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_cg_nodes_name ON cg_nodes (repo_id, branch, name_lower);
      CREATE INDEX IF NOT EXISTS idx_cg_nodes_qual ON cg_nodes (repo_id, branch, qualified_lower);
      CREATE INDEX IF NOT EXISTS idx_cg_edges_callee ON cg_edges (repo_id, branch, callee_name_lower);
      CREATE INDEX IF NOT EXISTS idx_cg_edges_callee_id ON cg_edges (repo_id, branch, callee_id);
      CREATE INDEX IF NOT EXISTS idx_cg_edges_caller_id ON cg_edges (repo_id, branch, caller_id);
      CREATE INDEX IF NOT EXISTS idx_cg_edges_caller_name ON cg_edges (repo_id, branch, caller_name_lower);
    `);
  }

  close(): void {
    this.db.close();
  }

  getSnapshotSummary(repoId: string, branch: string): BranchKnowledgeSummary | undefined {
    const row = this.db
      .prepare(
        `SELECT branch, head_sha, last_commit_date, last_commit_subject,
                file_count, symbol_count, call_edge_count, indexed_at
         FROM cg_branch_snapshots
         WHERE repo_id = ? AND branch = ?`
      )
      .get(repoId, branch) as
      | {
          branch: string;
          head_sha: string;
          last_commit_date: string | null;
          last_commit_subject: string | null;
          file_count: number;
          symbol_count: number;
          call_edge_count: number;
          indexed_at: string;
        }
      | undefined;

    if (!row) return undefined;
    return {
      branch: row.branch,
      headSha: row.head_sha,
      lastCommitDate: row.last_commit_date ?? undefined,
      lastCommitSubject: row.last_commit_subject ?? undefined,
      fileCount: row.file_count,
      symbolCount: row.symbol_count,
      callEdgeCount: row.call_edge_count,
      indexedAt: row.indexed_at,
      status: "ready",
    };
  }

  hasSnapshot(repoId: string, branch: string): boolean {
    return Boolean(this.getSnapshotSummary(repoId, branch));
  }

  /**
   * Async, non-blocking branch indexer (safe to run either in a Worker thread or cooperatively on main loop).
   */
  async indexBranchAsync(
    repoId: string,
    repoRoot: string,
    branchInfo: GitBranchInfo,
    options: {
      force?: boolean;
      onProgress?: (processed: number, total: number) => void;
    } = {}
  ): Promise<{ summary: BranchKnowledgeSummary; skipped: boolean }> {
    const existing = this.getSnapshotSummary(repoId, branchInfo.name);
    if (
      !options.force &&
      existing &&
      existing.headSha === branchInfo.sha &&
      branchInfo.sha !== "local" &&
      branchInfo.sha !== "unknown"
    ) {
      return { skipped: true, summary: existing };
    }

    const isGit = hasGitRepo(repoRoot);
    const gitRef = isGit ? (await resolveGitRefAsync(repoRoot, branchInfo.name)).ref : "HEAD";
    const files = (
      isGit ? await listGitFilesAtRefAsync(repoRoot, gitRef) : walkLocalSourceFiles(repoRoot)
    ).filter((f) => INDEXABLE_EXTS.has(path.extname(f).toLowerCase()));

    const allNodes: CallGraphNode[] = [];
    const rawEdges: Array<Omit<CallGraphEdge, "calleeId" | "calleePath" | "calleeLine">> = [];

    for (let i = 0; i < files.length; i++) {
      const relPath = files[i];
      let content = "";
      try {
        content = isGit
          ? await readGitFileAtRefAsync(repoRoot, gitRef, relPath)
          : await fs.promises.readFile(path.join(repoRoot, ...relPath.split("/")), "utf8");
      } catch {
        continue;
      }

      if (content.length > 512 * 1024 || content.includes("\0")) continue;
      const extracted = extractFileCallGraph(relPath, content);
      allNodes.push(...extracted.nodes);
      rawEdges.push(...extracted.rawEdges);

      if (options.onProgress && (i % 10 === 0 || i === files.length - 1)) {
        options.onProgress(i + 1, files.length);
      }
      // Yield cooperatively every 8 files so event loop stays snappy even when not in a Worker
      if (i % 8 === 7) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    const edges = linkEdges(allNodes, rawEdges);
    const summary = this.writeBranchSnapshot(repoId, branchInfo, files.length, allNodes, edges);
    return { skipped: false, summary };
  }

  /**
   * Synchronous wrapper preserved for direct unit/CLI callers.
   */
  indexBranch(
    repoId: string,
    repoRoot: string,
    branchInfo: GitBranchInfo,
    options: {
      force?: boolean;
      onProgress?: (processed: number, total: number) => void;
    } = {}
  ): { summary: BranchKnowledgeSummary; skipped: boolean } {
    const existing = this.getSnapshotSummary(repoId, branchInfo.name);
    if (
      !options.force &&
      existing &&
      existing.headSha === branchInfo.sha &&
      branchInfo.sha !== "local" &&
      branchInfo.sha !== "unknown"
    ) {
      return { skipped: true, summary: existing };
    }

    const isGit = hasGitRepo(repoRoot);
    const gitRef = isGit ? resolveGitRef(repoRoot, branchInfo.name).ref : "HEAD";
    const files = (isGit ? listGitFilesAtRef(repoRoot, gitRef) : walkLocalSourceFiles(repoRoot))
      .filter((f) => INDEXABLE_EXTS.has(path.extname(f).toLowerCase()));

    const allNodes: CallGraphNode[] = [];
    const rawEdges: Array<Omit<CallGraphEdge, "calleeId" | "calleePath" | "calleeLine">> = [];

    for (let i = 0; i < files.length; i++) {
      const relPath = files[i];
      let content = "";
      try {
        content = isGit
          ? readGitFileAtRef(repoRoot, gitRef, relPath)
          : fs.readFileSync(path.join(repoRoot, ...relPath.split("/")), "utf8");
      } catch {
        continue;
      }

      if (content.length > 512 * 1024 || content.includes("\0")) continue;
      const extracted = extractFileCallGraph(relPath, content);
      allNodes.push(...extracted.nodes);
      rawEdges.push(...extracted.rawEdges);

      if (options.onProgress && (i % 10 === 0 || i === files.length - 1)) {
        options.onProgress(i + 1, files.length);
      }
    }

    const edges = linkEdges(allNodes, rawEdges);
    const summary = this.writeBranchSnapshot(repoId, branchInfo, files.length, allNodes, edges);
    return { skipped: false, summary };
  }

  private writeBranchSnapshot(
    repoId: string,
    branchInfo: GitBranchInfo,
    fileCount: number,
    nodes: CallGraphNode[],
    edges: CallGraphEdge[]
  ): BranchKnowledgeSummary {
    const indexedAt = new Date().toISOString();
    runInTransaction(this.db, () => {
      this.db.prepare("DELETE FROM cg_edges WHERE repo_id = ? AND branch = ?").run(repoId, branchInfo.name);
      this.db.prepare("DELETE FROM cg_nodes WHERE repo_id = ? AND branch = ?").run(repoId, branchInfo.name);

      const insNode = this.db.prepare(
        `INSERT INTO cg_nodes
         (repo_id, branch, node_id, name, name_lower, qualified_name, qualified_lower, kind, path, line, container, signature, dependencies_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const n of nodes) {
        insNode.run(
          repoId,
          branchInfo.name,
          n.id,
          n.name,
          n.name.toLowerCase(),
          n.qualifiedName,
          n.qualifiedName.toLowerCase(),
          n.kind,
          n.path,
          n.line,
          n.container ?? null,
          n.signature,
          JSON.stringify(n.dependencies)
        );
      }

      const insEdge = this.db.prepare(
        `INSERT INTO cg_edges
         (repo_id, branch, caller_id, caller_name, caller_name_lower, caller_path, caller_line, callee_name, callee_name_lower, callee_id, callee_path, callee_line, call_line, kind)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const e of edges) {
        insEdge.run(
          repoId,
          branchInfo.name,
          e.callerId,
          e.callerName,
          e.callerName.toLowerCase(),
          e.callerPath,
          e.callerLine,
          e.calleeName,
          e.calleeName.toLowerCase(),
          e.calleeId ?? null,
          e.calleePath ?? null,
          e.calleeLine ?? null,
          e.callLine,
          e.kind
        );
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO cg_branch_snapshots
           (repo_id, branch, head_sha, last_commit_date, last_commit_subject, file_count, symbol_count, call_edge_count, indexed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          repoId,
          branchInfo.name,
          branchInfo.sha,
          branchInfo.date || null,
          branchInfo.subject || null,
          fileCount,
          nodes.length,
          edges.length,
          indexedAt
        );
    });

    return {
      branch: branchInfo.name,
      headSha: branchInfo.sha,
      lastCommitDate: branchInfo.date,
      lastCommitSubject: branchInfo.subject,
      fileCount,
      symbolCount: nodes.length,
      callEdgeCount: edges.length,
      indexedAt,
      status: "ready",
    };
  }

  getRepoBranchSummaries(repoId: string): BranchKnowledgeSummary[] {
    const rows = this.db
      .prepare(
        `SELECT branch, head_sha, last_commit_date, last_commit_subject,
                file_count, symbol_count, call_edge_count, indexed_at
         FROM cg_branch_snapshots
         WHERE repo_id = ?
         ORDER BY branch ASC`
      )
      .all(repoId) as Array<{
      branch: string;
      head_sha: string;
      last_commit_date: string | null;
      last_commit_subject: string | null;
      file_count: number;
      symbol_count: number;
      call_edge_count: number;
      indexed_at: string;
    }>;

    return rows.map((row) => ({
      branch: row.branch,
      headSha: row.head_sha,
      lastCommitDate: row.last_commit_date ?? undefined,
      lastCommitSubject: row.last_commit_subject ?? undefined,
      fileCount: row.file_count,
      symbolCount: row.symbol_count,
      callEdgeCount: row.call_edge_count,
      indexedAt: row.indexed_at,
      status: "ready",
    }));
  }

  getTotals(): { totalBranches: number; totalSymbols: number; totalCallEdges: number } {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS totalBranches,
                COALESCE(SUM(symbol_count), 0) AS totalSymbols,
                COALESCE(SUM(call_edge_count), 0) AS totalCallEdges
         FROM cg_branch_snapshots`
      )
      .get() as { totalBranches: number; totalSymbols: number; totalCallEdges: number };
    return {
      totalBranches: row?.totalBranches ?? 0,
      totalSymbols: row?.totalSymbols ?? 0,
      totalCallEdges: row?.totalCallEdges ?? 0,
    };
  }

  removeRepo(repoId: string): void {
    runInTransaction(this.db, () => {
      this.db.prepare("DELETE FROM cg_edges WHERE repo_id = ?").run(repoId);
      this.db.prepare("DELETE FROM cg_nodes WHERE repo_id = ?").run(repoId);
      this.db.prepare("DELETE FROM cg_branch_snapshots WHERE repo_id = ?").run(repoId);
    });
  }

  queryCallGraph(
    repoId: string,
    branch: string,
    symbol: string,
    direction: "callers" | "callees" | "both" = "both",
    maxResults = 40
  ): CallGraphQueryResult | undefined {
    const snap = this.getSnapshotSummary(repoId, branch);
    if (!snap) return undefined;

    const q = symbol.trim().toLowerCase();
    const nodeRows = this.db
      .prepare(
        `SELECT node_id, name, qualified_name, kind, path, line, container, signature, dependencies_json
         FROM cg_nodes
         WHERE repo_id = ? AND branch = ?
           AND (name_lower = ? OR qualified_lower = ? OR qualified_lower LIKE ? OR qualified_lower LIKE ?)
         LIMIT 20`
      )
      .all(repoId, branch, q, q, `%.${q}`, `%::${q}`) as Array<{
      node_id: string;
      name: string;
      qualified_name: string;
      kind: CallGraphNode["kind"];
      path: string;
      line: number;
      container: string | null;
      signature: string;
      dependencies_json: string;
    }>;

    const matchedNodes = nodeRows.map((n) => ({
      id: n.node_id,
      name: n.name,
      qualifiedName: n.qualified_name,
      kind: n.kind,
      path: n.path,
      line: n.line,
      container: n.container ?? undefined,
      signature: n.signature,
      dependencies: JSON.parse(n.dependencies_json) as string[],
      citation: formatCitation(repoId, snap.headSha, n.path, n.line, undefined, branch),
    }));

    const matchedIds = matchedNodes.map((n) => n.id);
    const matchedShortNames = [...new Set([q, ...matchedNodes.map((n) => n.name.toLowerCase())])];

    const callers: CallGraphQueryResult["callers"] = [];
    const callees: CallGraphQueryResult["callees"] = [];

    if (direction === "callers" || direction === "both") {
      const namePlaceholders = matchedShortNames.map(() => "?").join(", ");
      const idClause =
        matchedIds.length > 0
          ? `callee_id IN (${matchedIds.map(() => "?").join(", ")}) OR `
          : "";
      const rows = this.db
        .prepare(
          `SELECT caller_name, caller_path, caller_line, call_line, callee_name
           FROM cg_edges
           WHERE repo_id = ? AND branch = ?
             AND (${idClause}callee_name_lower IN (${namePlaceholders}))
           LIMIT ?`
        )
        .all(repoId, branch, ...matchedIds, ...matchedShortNames, maxResults) as Array<{
        caller_name: string;
        caller_path: string;
        caller_line: number;
        call_line: number;
        callee_name: string;
      }>;

      for (const r of rows) {
        callers.push({
          callerName: r.caller_name,
          callerPath: r.caller_path,
          callerLine: r.caller_line,
          callLine: r.call_line,
          calleeName: r.callee_name,
          citation: formatCitation(repoId, snap.headSha, r.caller_path, r.call_line, undefined, branch),
        });
      }
    }

    if (direction === "callees" || direction === "both") {
      const idClause =
        matchedIds.length > 0
          ? `caller_id IN (${matchedIds.map(() => "?").join(", ")}) OR `
          : "";
      const rows = this.db
        .prepare(
          `SELECT caller_name, caller_path, callee_name, callee_path, callee_line, call_line
           FROM cg_edges
           WHERE repo_id = ? AND branch = ?
             AND (${idClause}caller_name_lower = ? OR caller_name_lower LIKE ?)
           LIMIT ?`
        )
        .all(repoId, branch, ...matchedIds, q, `%.${q}`, maxResults) as Array<{
        caller_name: string;
        caller_path: string;
        callee_name: string;
        callee_path: string | null;
        callee_line: number | null;
        call_line: number;
      }>;

      for (const r of rows) {
        callees.push({
          callerName: r.caller_name,
          calleeName: r.callee_name,
          calleePath: r.callee_path ?? undefined,
          calleeLine: r.callee_line ?? undefined,
          callLine: r.call_line,
          resolved: Boolean(r.callee_path),
          citation: r.callee_path
            ? formatCitation(repoId, snap.headSha, r.callee_path, r.callee_line ?? undefined, undefined, branch)
            : formatCitation(repoId, snap.headSha, r.caller_path, r.call_line, undefined, branch),
        });
      }
    }

    return {
      repo: repoId,
      branch,
      commitSha: snap.headSha,
      symbol,
      matchedNodes,
      callers,
      callees,
    };
  }
}
