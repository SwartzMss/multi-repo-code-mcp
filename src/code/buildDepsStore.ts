import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import {
  checkpointWal,
  openWalSqlite,
  optimizeAndCloseSqlite,
  runInTransaction,
} from "../storage/sqliteDb.js";
import type { BranchGraphEdge, BranchGraphNode, BranchGraphResult } from "./callGraph.js";
import {
  parseCmakeDot,
  type BuildLinkType,
  type BuildTargetKind,
} from "./cmakeDotParser.js";
import { DEFAULT_SCIP_VARIANT } from "./scipStore.js";

export interface BuildDepsImportResult {
  repoId: string;
  branch: string;
  variant: string;
  commitSha: string;
  targetCount: number;
  edgeCount: number;
}

export interface BuildDepsSnapshotSummary {
  repoId: string;
  branch: string;
  variant: string;
  commitSha: string;
  sourcePath: string;
  targetCount: number;
  edgeCount: number;
  importedAt: string;
}

export interface BuildTargetDependencyItem {
  name: string;
  kind: BuildTargetKind;
  isExternal: boolean;
  linkType: BuildLinkType;
}

export interface BuildDepsPlatformDiff {
  otherVariant: string;
  onlyInCurrent: string[];
  onlyInOther: string[];
}

export interface BuildDepsQueryResult {
  repo: string;
  branch: string;
  variant: string;
  availableVariants: string[];
  commitSha: string;
  sourcePath: string;
  totalTargets: number;
  totalEdges: number;
  target?: {
    name: string;
    kind: BuildTargetKind;
    isExternal: boolean;
    dependencies: BuildTargetDependencyItem[];
    dependents: BuildTargetDependencyItem[];
    transitiveDependents: string[];
    platformDiff?: BuildDepsPlatformDiff[];
  };
  targetsSummary?: {
    executables: string[];
    sharedLibs: string[];
    staticLibs: string[];
    interfaceLibs: string[];
    externalCount: number;
    topDependedTargets: Array<{
      name: string;
      kind: BuildTargetKind;
      dependentCount: number;
      dependencyCount: number;
    }>;
  };
}

function normalizeVariant(variant?: string): string {
  const clean = (variant ?? "").trim();
  return clean || DEFAULT_SCIP_VARIANT;
}

/**
 * SQLite WAL store for CMake `--graphviz=deps.dot` target dependency graphs,
 * keyed identically to SCIP by `(repo_id, branch, variant)`.
 */
export class BuildDepsStore {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dirOrFile: string) {
    this.dbPath = dirOrFile.endsWith(".sqlite")
      ? path.resolve(dirOrFile)
      : path.resolve(dirOrFile, "build-deps.sqlite");
    this.db = openWalSqlite(this.dbPath);
    this.initSchema();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS build_dep_snapshots (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        variant TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        source_path TEXT NOT NULL,
        target_count INTEGER NOT NULL,
        edge_count INTEGER NOT NULL,
        imported_at TEXT NOT NULL,
        PRIMARY KEY (repo_id, branch, variant)
      );

      CREATE TABLE IF NOT EXISTS build_dep_targets (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        variant TEXT NOT NULL,
        node_id TEXT NOT NULL,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        is_external INTEGER NOT NULL,
        PRIMARY KEY (repo_id, branch, variant, node_id)
      );
      CREATE INDEX IF NOT EXISTS idx_bdt_name ON build_dep_targets (repo_id, branch, variant, name);

      CREATE TABLE IF NOT EXISTS build_dep_edges (
        repo_id TEXT NOT NULL,
        branch TEXT NOT NULL,
        variant TEXT NOT NULL,
        source_id TEXT NOT NULL,
        target_id TEXT NOT NULL,
        link_type TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_bde_src ON build_dep_edges (repo_id, branch, variant, source_id);
      CREATE INDEX IF NOT EXISTS idx_bde_tgt ON build_dep_edges (repo_id, branch, variant, target_id);
    `);
  }

  close(): void {
    optimizeAndCloseSqlite(this.db);
  }

  importDotText(
    repoId: string,
    dotText: string,
    commitSha: string,
    branch = "main",
    variant = DEFAULT_SCIP_VARIANT,
    sourcePath = "deps.dot"
  ): BuildDepsImportResult {
    const parsed = parseCmakeDot(dotText);
    if (parsed.targets.length === 0) {
      throw new Error("未在 DOT 文件中解析到有效的 CMake 构建目标");
    }
    const cleanBranch = branch.trim() || "main";
    const cleanVariant = normalizeVariant(variant);
    const now = new Date().toISOString();

    runInTransaction(this.db, () => {
      this.db
        .prepare("DELETE FROM build_dep_targets WHERE repo_id = ? AND branch = ? AND variant = ?")
        .run(repoId, cleanBranch, cleanVariant);
      this.db
        .prepare("DELETE FROM build_dep_edges WHERE repo_id = ? AND branch = ? AND variant = ?")
        .run(repoId, cleanBranch, cleanVariant);

      const insTarget = this.db.prepare(
        `INSERT OR REPLACE INTO build_dep_targets (repo_id, branch, variant, node_id, name, kind, is_external)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      for (const t of parsed.targets) {
        insTarget.run(
          repoId,
          cleanBranch,
          cleanVariant,
          t.nodeId,
          t.name,
          t.kind,
          t.isExternal ? 1 : 0
        );
      }

      const insEdge = this.db.prepare(
        `INSERT INTO build_dep_edges (repo_id, branch, variant, source_id, target_id, link_type)
         VALUES (?, ?, ?, ?, ?, ?)`
      );
      for (const e of parsed.edges) {
        insEdge.run(repoId, cleanBranch, cleanVariant, e.sourceId, e.targetId, e.linkType);
      }

      this.db
        .prepare(
          `INSERT OR REPLACE INTO build_dep_snapshots
           (repo_id, branch, variant, commit_sha, source_path, target_count, edge_count, imported_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          repoId,
          cleanBranch,
          cleanVariant,
          commitSha || "unknown",
          sourcePath,
          parsed.targets.length,
          parsed.edges.length,
          now
        );
    });

    checkpointWal(this.db, "PASSIVE");
    return {
      repoId,
      branch: cleanBranch,
      variant: cleanVariant,
      commitSha: commitSha || "unknown",
      targetCount: parsed.targets.length,
      edgeCount: parsed.edges.length,
    };
  }

  hasDeps(repoId: string, branch?: string): boolean {
    if (branch) {
      const row = this.db
        .prepare("SELECT 1 FROM build_dep_snapshots WHERE repo_id = ? AND branch = ? LIMIT 1")
        .get(repoId, branch);
      return Boolean(row);
    }
    const row = this.db
      .prepare("SELECT 1 FROM build_dep_snapshots WHERE repo_id = ? LIMIT 1")
      .get(repoId);
    return Boolean(row);
  }

  listVariants(repoId: string, branch?: string): string[] {
    const rows = (
      branch
        ? this.db
            .prepare(
              "SELECT DISTINCT variant FROM build_dep_snapshots WHERE repo_id = ? AND branch = ? ORDER BY variant"
            )
            .all(repoId, branch)
        : this.db
            .prepare("SELECT DISTINCT variant FROM build_dep_snapshots WHERE repo_id = ? ORDER BY variant")
            .all(repoId)
    ) as Array<{ variant: string }>;
    return rows.map((r) => r.variant);
  }

  listBranches(repoId: string): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT branch FROM build_dep_snapshots WHERE repo_id = ? ORDER BY branch")
      .all(repoId) as Array<{ branch: string }>;
    return rows.map((r) => r.branch);
  }

  listSnapshots(repoId?: string): BuildDepsSnapshotSummary[] {
    const rows = (
      repoId
        ? this.db
            .prepare(
              "SELECT * FROM build_dep_snapshots WHERE repo_id = ? ORDER BY branch, variant"
            )
            .all(repoId)
        : this.db
            .prepare("SELECT * FROM build_dep_snapshots ORDER BY repo_id, branch, variant")
            .all()
    ) as Array<{
      repo_id: string;
      branch: string;
      variant: string;
      commit_sha: string;
      source_path: string;
      target_count: number;
      edge_count: number;
      imported_at: string;
    }>;

    return rows.map((r) => ({
      repoId: r.repo_id,
      branch: r.branch,
      variant: r.variant,
      commitSha: r.commit_sha,
      sourcePath: r.source_path,
      targetCount: r.target_count,
      edgeCount: r.edge_count,
      importedAt: r.imported_at,
    }));
  }

  removeRepo(repoId: string): void {
    runInTransaction(this.db, () => {
      this.db.prepare("DELETE FROM build_dep_snapshots WHERE repo_id = ?").run(repoId);
      this.db.prepare("DELETE FROM build_dep_targets WHERE repo_id = ?").run(repoId);
      this.db.prepare("DELETE FROM build_dep_edges WHERE repo_id = ?").run(repoId);
    });
  }

  private resolveSnapshot(
    repoId: string,
    branch?: string,
    variant?: string
  ): BuildDepsSnapshotSummary | undefined {
    const all = this.listSnapshots(repoId);
    if (all.length === 0) return undefined;
    const byBranch = branch ? all.filter((s) => s.branch === branch) : all;
    const pool = byBranch.length > 0 ? byBranch : all;
    if (variant) {
      const exact = pool.find((s) => s.variant.toLowerCase() === variant.trim().toLowerCase());
      if (exact) return exact;
    }
    return pool[0];
  }

  private loadRawGraph(repoId: string, branch: string, variant: string): {
    targets: Array<{ nodeId: string; name: string; kind: BuildTargetKind; isExternal: boolean }>;
    edges: Array<{ sourceId: string; targetId: string; linkType: BuildLinkType }>;
  } {
    const tRows = this.db
      .prepare(
        "SELECT node_id, name, kind, is_external FROM build_dep_targets WHERE repo_id = ? AND branch = ? AND variant = ?"
      )
      .all(repoId, branch, variant) as Array<{
      node_id: string;
      name: string;
      kind: BuildTargetKind;
      is_external: number;
    }>;
    const eRows = this.db
      .prepare(
        "SELECT source_id, target_id, link_type FROM build_dep_edges WHERE repo_id = ? AND branch = ? AND variant = ?"
      )
      .all(repoId, branch, variant) as Array<{
      source_id: string;
      target_id: string;
      link_type: BuildLinkType;
    }>;

    return {
      targets: tRows.map((r) => ({
        nodeId: r.node_id,
        name: r.name,
        kind: r.kind,
        isExternal: r.is_external === 1,
      })),
      edges: eRows.map((r) => ({
        sourceId: r.source_id,
        targetId: r.target_id,
        linkType: r.link_type,
      })),
    };
  }

  /**
   * Queries CMake build target dependencies for MCP `get_build_deps`:
   * - Without `target`: lists executables, shared/static/interface libs & top-depended targets.
   * - With `target`: returns direct dependencies, direct dependents, transitive blast radius,
   *   and cross-platform link differences when multiple variants exist.
   */
  queryTargetDeps(
    repoId: string,
    options: { branch?: string; variant?: string; target?: string } = {}
  ): BuildDepsQueryResult | undefined {
    const snap = this.resolveSnapshot(repoId, options.branch, options.variant);
    if (!snap) return undefined;

    const availableVariants = this.listVariants(repoId, snap.branch);
    const { targets, edges } = this.loadRawGraph(repoId, snap.branch, snap.variant);
    const byId = new Map(targets.map((t) => [t.nodeId, t]));

    const outEdges = new Map<string, Array<{ targetId: string; linkType: BuildLinkType }>>();
    const inEdges = new Map<string, Array<{ sourceId: string; linkType: BuildLinkType }>>();
    for (const e of edges) {
      const o = outEdges.get(e.sourceId) ?? [];
      o.push({ targetId: e.targetId, linkType: e.linkType });
      outEdges.set(e.sourceId, o);

      const i = inEdges.get(e.targetId) ?? [];
      i.push({ sourceId: e.sourceId, linkType: e.linkType });
      inEdges.set(e.targetId, i);
    }

    const queryTarget = options.target?.trim();
    if (!queryTarget) {
      const executables: string[] = [];
      const sharedLibs: string[] = [];
      const staticLibs: string[] = [];
      const interfaceLibs: string[] = [];
      let externalCount = 0;

      for (const t of targets) {
        if (t.kind === "executable") executables.push(t.name);
        else if (t.kind === "shared_lib") sharedLibs.push(t.name);
        else if (t.kind === "static_lib") staticLibs.push(t.name);
        else if (t.kind === "interface_lib") interfaceLibs.push(t.name);
        else if (t.isExternal) externalCount += 1;
      }

      const topDependedTargets = targets
        .map((t) => ({
          name: t.name,
          kind: t.kind,
          dependentCount: (inEdges.get(t.nodeId) ?? []).length,
          dependencyCount: (outEdges.get(t.nodeId) ?? []).length,
        }))
        .sort((a, b) => b.dependentCount - a.dependentCount || b.dependencyCount - a.dependencyCount)
        .slice(0, 20);

      return {
        repo: repoId,
        branch: snap.branch,
        variant: snap.variant,
        availableVariants,
        commitSha: snap.commitSha,
        sourcePath: snap.sourcePath,
        totalTargets: targets.length,
        totalEdges: edges.length,
        targetsSummary: {
          executables: executables.sort(),
          sharedLibs: sharedLibs.sort(),
          staticLibs: staticLibs.sort(),
          interfaceLibs: interfaceLibs.sort(),
          externalCount,
          topDependedTargets,
        },
      };
    }

    const lowerQ = queryTarget.toLowerCase();
    const matched =
      targets.find((t) => t.name.toLowerCase() === lowerQ) ??
      targets.find((t) => t.name.toLowerCase().includes(lowerQ));

    if (!matched) {
      return {
        repo: repoId,
        branch: snap.branch,
        variant: snap.variant,
        availableVariants,
        commitSha: snap.commitSha,
        sourcePath: snap.sourcePath,
        totalTargets: targets.length,
        totalEdges: edges.length,
      };
    }

    const dependencies: BuildTargetDependencyItem[] = (outEdges.get(matched.nodeId) ?? [])
      .map((e) => {
        const tgt = byId.get(e.targetId);
        if (!tgt) return undefined;
        return {
          name: tgt.name,
          kind: tgt.kind,
          isExternal: tgt.isExternal,
          linkType: e.linkType,
        };
      })
      .filter((x): x is BuildTargetDependencyItem => Boolean(x))
      .sort((a, b) => a.name.localeCompare(b.name));

    const dependents: BuildTargetDependencyItem[] = (inEdges.get(matched.nodeId) ?? [])
      .map((e) => {
        const src = byId.get(e.sourceId);
        if (!src) return undefined;
        return {
          name: src.name,
          kind: src.kind,
          isExternal: src.isExternal,
          linkType: e.linkType,
        };
      })
      .filter((x): x is BuildTargetDependencyItem => Boolean(x))
      .sort((a, b) => a.name.localeCompare(b.name));

    // BFS upstream transitive dependents (blast radius if `matched` changes)
    const visited = new Set<string>([matched.nodeId]);
    const queue = [matched.nodeId];
    const transitiveNames: string[] = [];
    while (queue.length > 0 && transitiveNames.length < 200) {
      const cur = queue.shift()!;
      for (const edge of inEdges.get(cur) ?? []) {
        if (visited.has(edge.sourceId)) continue;
        visited.add(edge.sourceId);
        const node = byId.get(edge.sourceId);
        if (node) {
          transitiveNames.push(node.name);
          queue.push(edge.sourceId);
        }
      }
    }

    // Cross-platform dependency diff when multiple variants exist for this repo/branch
    const platformDiff: BuildDepsPlatformDiff[] = [];
    const currentDepSet = new Set(dependencies.map((d) => d.name));
    for (const otherVariant of availableVariants) {
      if (otherVariant === snap.variant) continue;
      const otherRaw = this.loadRawGraph(repoId, snap.branch, otherVariant);
      const otherMatch = otherRaw.targets.find(
        (t) => t.name.toLowerCase() === matched.name.toLowerCase()
      );
      if (!otherMatch) continue;
      const otherById = new Map(otherRaw.targets.map((t) => [t.nodeId, t]));
      const otherDepSet = new Set(
        otherRaw.edges
          .filter((e) => e.sourceId === otherMatch.nodeId)
          .map((e) => otherById.get(e.targetId)?.name)
          .filter((n): n is string => Boolean(n))
      );
      const onlyInCurrent = [...currentDepSet].filter((d) => !otherDepSet.has(d)).sort();
      const onlyInOther = [...otherDepSet].filter((d) => !currentDepSet.has(d)).sort();
      if (onlyInCurrent.length > 0 || onlyInOther.length > 0) {
        platformDiff.push({ otherVariant, onlyInCurrent, onlyInOther });
      }
    }

    return {
      repo: repoId,
      branch: snap.branch,
      variant: snap.variant,
      availableVariants,
      commitSha: snap.commitSha,
      sourcePath: snap.sourcePath,
      totalTargets: targets.length,
      totalEdges: edges.length,
      target: {
        name: matched.name,
        kind: matched.kind,
        isExternal: matched.isExternal,
        dependencies,
        dependents,
        transitiveDependents: transitiveNames.sort(),
        platformDiff: platformDiff.length > 0 ? platformDiff : undefined,
      },
    };
  }

  /**
   * Builds a `BranchGraphResult` compatible with the Web Knowledge Graph radial SVG canvas.
   */
  getBranchGraph(
    repoId: string,
    branch?: string,
    options: { focusSymbol?: string; maxNodes?: number; variant?: string } = {}
  ): BranchGraphResult | undefined {
    const snap = this.resolveSnapshot(repoId, branch, options.variant);
    if (!snap) return undefined;

    const availableVariants = this.listVariants(repoId, snap.branch);
    const { targets, edges } = this.loadRawGraph(repoId, snap.branch, snap.variant);
    const byId = new Map(targets.map((t) => [t.nodeId, t]));

    const inDeg = new Map<string, number>();
    const outDeg = new Map<string, number>();
    for (const t of targets) {
      inDeg.set(t.nodeId, 0);
      outDeg.set(t.nodeId, 0);
    }
    for (const e of edges) {
      outDeg.set(e.sourceId, (outDeg.get(e.sourceId) ?? 0) + 1);
      inDeg.set(e.targetId, (inDeg.get(e.targetId) ?? 0) + 1);
    }

    const maxNodes = Math.max(8, Math.min(Math.floor(options.maxNodes ?? 40), 120));
    const focusTerm = options.focusSymbol?.trim().toLowerCase();
    const focusIds = new Set<string>();
    const selectedIds = new Set<string>();

    if (focusTerm) {
      const matched = targets.filter((t) => t.name.toLowerCase().includes(focusTerm));
      for (const m of matched.slice(0, 6)) {
        focusIds.add(m.nodeId);
        selectedIds.add(m.nodeId);
      }
      for (const e of edges) {
        if (selectedIds.size >= maxNodes) break;
        if (focusIds.has(e.sourceId)) selectedIds.add(e.targetId);
        if (focusIds.has(e.targetId)) selectedIds.add(e.sourceId);
      }
    }

    if (selectedIds.size < maxNodes) {
      const ranked = [...targets].sort((a, b) => {
        const scoreA = (a.isExternal ? 0 : 100) + (inDeg.get(a.nodeId) ?? 0) + (outDeg.get(a.nodeId) ?? 0);
        const scoreB = (b.isExternal ? 0 : 100) + (inDeg.get(b.nodeId) ?? 0) + (outDeg.get(b.nodeId) ?? 0);
        return scoreB - scoreA || a.name.localeCompare(b.name);
      });
      for (const t of ranked) {
        if (selectedIds.size >= maxNodes) break;
        selectedIds.add(t.nodeId);
      }
    }

    const kindLabelMap: Record<BuildTargetKind, string> = {
      executable: "CMake 可执行程序",
      shared_lib: "CMake 动态库 (.so)",
      static_lib: "CMake 静态库 (.a)",
      interface_lib: "CMake 接口/头文件库",
      module_lib: "CMake 模块库",
      object_lib: "CMake 对象库",
      external: "外部 / 系统依赖库",
    };

    const nodes: BranchGraphNode[] = [...selectedIds]
      .map((id) => byId.get(id))
      .filter((t): t is NonNullable<typeof t> => Boolean(t))
      .map((t) => ({
        id: t.nodeId,
        label: t.name,
        qualifiedName: t.name,
        kind: t.kind,
        path: kindLabelMap[t.kind] || t.kind,
        line: 0,
        signature: `${kindLabelMap[t.kind] || t.kind} · ${snap.variant}`,
        inDegree: inDeg.get(t.nodeId) ?? 0,
        outDegree: outDeg.get(t.nodeId) ?? 0,
        isFocus: focusIds.has(t.nodeId),
        isExternal: t.isExternal,
      }));

    const shownEdges: BranchGraphEdge[] = edges
      .filter((e) => selectedIds.has(e.sourceId) && selectedIds.has(e.targetId))
      .map((e) => ({
        source: e.sourceId,
        target: e.targetId,
        label: e.linkType.toUpperCase(),
        weight: 1,
        kind: "build_dep",
        linkType: e.linkType,
      }));

    const topHubs = [...targets]
      .sort((a, b) => {
        const da = (inDeg.get(a.nodeId) ?? 0) + (outDeg.get(a.nodeId) ?? 0);
        const db = (inDeg.get(b.nodeId) ?? 0) + (outDeg.get(b.nodeId) ?? 0);
        return db - da || a.name.localeCompare(b.name);
      })
      .slice(0, 20)
      .map((t) => ({
        id: t.nodeId,
        name: t.name,
        qualifiedName: t.name,
        kind: t.kind,
        path: kindLabelMap[t.kind] || t.kind,
        line: 0,
        inDegree: inDeg.get(t.nodeId) ?? 0,
        outDegree: outDeg.get(t.nodeId) ?? 0,
      }));

    const symbols = [...targets]
      .sort((a, b) => a.name.localeCompare(b.name))
      .slice(0, 300)
      .map((t) => ({
        id: t.nodeId,
        name: t.name,
        qualifiedName: t.name,
        kind: t.kind,
        path: kindLabelMap[t.kind] || t.kind,
        line: 0,
      }));

    return {
      repo: repoId,
      branch: snap.branch,
      headSha: snap.commitSha,
      mode: "deps",
      source: "cmake",
      variant: snap.variant,
      availableVariants,
      hasScip: false,
      focusSymbol: options.focusSymbol,
      stats: {
        totalFiles: targets.filter((t) => !t.isExternal).length,
        totalSymbols: targets.length,
        totalEdges: edges.length,
        shownNodes: nodes.length,
        shownEdges: shownEdges.length,
      },
      nodes,
      edges: shownEdges,
      topHubs,
      symbols,
    };
  }
}
