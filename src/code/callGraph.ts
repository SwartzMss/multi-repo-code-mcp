import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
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
  readGitFileAtRef,
  resolveGitRef,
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

export interface PersistedBranchGraph {
  repoId: string;
  branch: string;
  headSha: string;
  lastCommitDate?: string;
  lastCommitSubject?: string;
  fileCount: number;
  indexedAt: string;
  nodes: CallGraphNode[];
  edges: CallGraphEdge[];
}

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

function graphFileName(repoId: string, branch: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${repoId}\0${branch}`)
    .digest("hex")
    .slice(0, 8);
  const safeRepo = repoId.replace(/[^A-Za-z0-9._-]/g, "__");
  const safeBranch = branch.replace(/[^A-Za-z0-9._-]/g, "__");
  return `${safeRepo}___${safeBranch}__${hash}.graph.json`;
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
): { nodes: CallGraphNode[]; rawEdges: Array<Omit<CallGraphEdge, "calleeId" | "calleePath" | "calleeLine">> } {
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

  // Identify callable symbol spans (method / function) using simple line-to-next-symbol / brace depth tracking
  const callables = nodes
    .filter((n) => n.kind === "method" || n.kind === "function")
    .sort((a, b) => a.line - b.line);

  const rawEdges: Array<Omit<CallGraphEdge, "calleeId" | "calleePath" | "calleeLine">> = [];

  for (let idx = 0; idx < callables.length; idx++) {
    const fn = callables[idx];
    const startIdx = fn.line - 1;
    const nextStartIdx = idx + 1 < callables.length ? callables[idx + 1].line - 1 : lines.length;

    // Skip pure declarations (e.g., C++ header prototypes ending with `;` and no `{`)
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

      // On the signature line, only scan body text after the method's opening `{`
      let scanText = stripped;
      if (li === startIdx) {
        const fnNameIdx = stripped.indexOf(fn.name);
        const afterName = fnNameIdx >= 0 ? stripped.slice(fnNameIdx + fn.name.length) : stripped;
        const bodyBraceIdx = afterName.indexOf("{");
        scanText = bodyBraceIdx >= 0 ? afterName.slice(bodyBraceIdx + 1) : "";
      }

      for (const ch of li === startIdx ? (stripped.includes("{") ? stripped.slice(stripped.indexOf(fn.name) >= 0 ? stripped.indexOf(fn.name) : 0) : "") : stripped) {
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

/**
 * Persistent multi-branch Code Knowledge & Call Graph store.
 * Maintains one lightweight graph snapshot per (repoId, branch).
 */
export class CallGraphStore {
  private readonly graphsDir: string;
  private readonly snapshots = new Map<string, Map<string, PersistedBranchGraph>>();

  constructor(graphsDir: string) {
    this.graphsDir = path.resolve(graphsDir);
    this.loadFromDisk();
  }

  /**
   * Builds or incrementally refreshes the code knowledge & call graph for one (repo, branch).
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
    const existing = this.snapshots.get(repoId)?.get(branchInfo.name);
    if (
      !options.force &&
      existing &&
      existing.headSha === branchInfo.sha &&
      branchInfo.sha !== "local" &&
      branchInfo.sha !== "unknown"
    ) {
      return {
        skipped: true,
        summary: this.toSummary(existing),
      };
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

    // Build quick name -> node lookup to resolve intra-repo call edges
    const byShortName = new Map<string, CallGraphNode[]>();
    for (const node of allNodes) {
      const bucket = byShortName.get(node.name) ?? [];
      bucket.push(node);
      byShortName.set(node.name, bucket);
    }

    const edges: CallGraphEdge[] = rawEdges.map((edge) => {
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

    const snapshot: PersistedBranchGraph = {
      repoId,
      branch: branchInfo.name,
      headSha: branchInfo.sha,
      lastCommitDate: branchInfo.date,
      lastCommitSubject: branchInfo.subject,
      fileCount: files.length,
      indexedAt: new Date().toISOString(),
      nodes: allNodes,
      edges,
    };

    this.saveSnapshot(snapshot);
    return { skipped: false, summary: this.toSummary(snapshot) };
  }

  getRepoBranchSummaries(repoId: string): BranchKnowledgeSummary[] {
    const repoMap = this.snapshots.get(repoId);
    if (!repoMap) return [];
    return [...repoMap.values()]
      .map((s) => this.toSummary(s))
      .sort((a, b) => a.branch.localeCompare(b.branch));
  }

  getSnapshot(repoId: string, branch: string): PersistedBranchGraph | undefined {
    return this.snapshots.get(repoId)?.get(branch);
  }

  getTotals(): { totalBranches: number; totalSymbols: number; totalCallEdges: number } {
    let totalBranches = 0;
    let totalSymbols = 0;
    let totalCallEdges = 0;
    for (const repoMap of this.snapshots.values()) {
      for (const snap of repoMap.values()) {
        totalBranches += 1;
        totalSymbols += snap.nodes.length;
        totalCallEdges += snap.edges.length;
      }
    }
    return { totalBranches, totalSymbols, totalCallEdges };
  }

  removeRepo(repoId: string): void {
    const repoMap = this.snapshots.get(repoId);
    if (repoMap) {
      for (const branch of repoMap.keys()) {
        const file = path.join(this.graphsDir, graphFileName(repoId, branch));
        if (fs.existsSync(file)) fs.rmSync(file, { force: true });
      }
      this.snapshots.delete(repoId);
    }
  }

  queryCallGraph(
    repoId: string,
    branch: string,
    symbol: string,
    direction: "callers" | "callees" | "both" = "both",
    maxResults = 40
  ): CallGraphQueryResult | undefined {
    const snap = this.snapshots.get(repoId)?.get(branch);
    if (!snap) return undefined;

    const q = symbol.trim().toLowerCase();
    const matchedNodes = snap.nodes.filter(
      (n) =>
        n.name.toLowerCase() === q ||
        n.qualifiedName.toLowerCase() === q ||
        n.qualifiedName.toLowerCase().endsWith(`.${q}`) ||
        n.qualifiedName.toLowerCase().endsWith(`::${q}`)
    );

    const matchedIds = new Set(matchedNodes.map((n) => n.id));
    const matchedShortNames = new Set([q, ...matchedNodes.map((n) => n.name.toLowerCase())]);

    const callers: CallGraphQueryResult["callers"] = [];
    const callees: CallGraphQueryResult["callees"] = [];

    if (direction === "callers" || direction === "both") {
      for (const edge of snap.edges) {
        if (callers.length >= maxResults) break;
        const isMatch =
          (edge.calleeId && matchedIds.has(edge.calleeId)) ||
          matchedShortNames.has(edge.calleeName.toLowerCase());
        if (!isMatch) continue;

        callers.push({
          callerName: edge.callerName,
          callerPath: edge.callerPath,
          callerLine: edge.callerLine,
          callLine: edge.callLine,
          calleeName: edge.calleeName,
          citation: formatCitation(
            repoId,
            snap.headSha,
            edge.callerPath,
            edge.callLine,
            undefined,
            branch
          ),
        });
      }
    }

    if (direction === "callees" || direction === "both") {
      for (const edge of snap.edges) {
        if (callees.length >= maxResults) break;
        const isMatch =
          matchedIds.has(edge.callerId) ||
          edge.callerName.toLowerCase() === q ||
          edge.callerName.toLowerCase().endsWith(`.${q}`);
        if (!isMatch) continue;

        callees.push({
          callerName: edge.callerName,
          calleeName: edge.calleeName,
          calleePath: edge.calleePath,
          calleeLine: edge.calleeLine,
          callLine: edge.callLine,
          resolved: Boolean(edge.calleePath),
          citation: edge.calleePath
            ? formatCitation(
                repoId,
                snap.headSha,
                edge.calleePath,
                edge.calleeLine,
                undefined,
                branch
              )
            : formatCitation(
                repoId,
                snap.headSha,
                edge.callerPath,
                edge.callLine,
                undefined,
                branch
              ),
        });
      }
    }

    return {
      repo: repoId,
      branch,
      commitSha: snap.headSha,
      symbol,
      matchedNodes: matchedNodes.slice(0, 20).map((n) => ({
        ...n,
        citation: formatCitation(repoId, snap.headSha, n.path, n.line, undefined, branch),
      })),
      callers,
      callees,
    };
  }

  private toSummary(snap: PersistedBranchGraph): BranchKnowledgeSummary {
    return {
      branch: snap.branch,
      headSha: snap.headSha,
      lastCommitDate: snap.lastCommitDate,
      lastCommitSubject: snap.lastCommitSubject,
      fileCount: snap.fileCount,
      symbolCount: snap.nodes.length,
      callEdgeCount: snap.edges.length,
      indexedAt: snap.indexedAt,
      status: "ready",
    };
  }

  private saveSnapshot(snap: PersistedBranchGraph): void {
    fs.mkdirSync(this.graphsDir, { recursive: true });
    const filePath = path.join(this.graphsDir, graphFileName(snap.repoId, snap.branch));
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(snap), "utf8");
    fs.renameSync(tmp, filePath);

    let repoMap = this.snapshots.get(snap.repoId);
    if (!repoMap) {
      repoMap = new Map();
      this.snapshots.set(snap.repoId, repoMap);
    }
    repoMap.set(snap.branch, snap);
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.graphsDir)) return;
    for (const file of fs.readdirSync(this.graphsDir)) {
      if (!file.endsWith(".graph.json")) continue;
      try {
        const parsed = JSON.parse(
          fs.readFileSync(path.join(this.graphsDir, file), "utf8")
        ) as PersistedBranchGraph;
        if (!parsed.repoId || !parsed.branch) continue;
        let repoMap = this.snapshots.get(parsed.repoId);
        if (!repoMap) {
          repoMap = new Map();
          this.snapshots.set(parsed.repoId, repoMap);
        }
        repoMap.set(parsed.branch, parsed);
      } catch {
        // Ignore corrupted graph files
      }
    }
  }
}
