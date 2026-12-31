import path from "node:path";

export type BuildTargetKind =
  | "executable"
  | "shared_lib"
  | "static_lib"
  | "interface_lib"
  | "module_lib"
  | "object_lib"
  | "external";

export type BuildLinkType = "public" | "private" | "interface";

export interface ParsedBuildTarget {
  nodeId: string;
  name: string;
  kind: BuildTargetKind;
  isExternal: boolean;
}

export interface ParsedBuildEdge {
  sourceId: string;
  targetId: string;
  linkType: BuildLinkType;
}

export interface ParsedCmakeDotGraph {
  targets: ParsedBuildTarget[];
  edges: ParsedBuildEdge[];
}

export interface DepsDotCandidate {
  path: string;
  mtime: number;
}

const NOISE_SEGMENTS = new Set([
  "third_party",
  "3rdparty",
  "vendor",
  "test",
  "tests",
  "unittest",
  "unittests",
  "cmakefiles",
  "mock",
  "mocks",
  ".git",
]);

/**
 * Strips CMake's `subgraph clusterLegend { ... }` block so sample legend nodes
 * ("Executable", "Static Library", etc.) never pollute the real target graph.
 */
function stripLegendSubgraph(raw: string): string {
  let out = raw;
  while (true) {
    const idx = out.search(/subgraph\s+"?clusterLegend"?\s*\{/i);
    if (idx < 0) break;
    const braceStart = out.indexOf("{", idx);
    if (braceStart < 0) break;
    let depth = 0;
    let inQuotes = false;
    let endIdx = braceStart;
    for (let i = braceStart; i < out.length; i++) {
      const ch = out[i];
      if (ch === '"' && out[i - 1] !== "\\") {
        inQuotes = !inQuotes;
        continue;
      }
      if (inQuotes) continue;
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          endIdx = i + 1;
          break;
        }
      }
    }
    out = `${out.slice(0, idx)}\n${out.slice(endIdx)}`;
  }
  return out;
}

function unquoteDotString(raw: string): string {
  const trimmed = raw.trim();
  const unwrapped =
    trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2
      ? trimmed.slice(1, -1)
      : trimmed;
  return unwrapped
    .replace(/\\n/g, "\n")
    .replace(/\\"/g, '"')
    .replace(/\\\\/g, "\\")
    .trim();
}

function parseDotAttrs(attrBlock: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const re = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*("(?:\\.|[^"\\])*"|[^,\s\]]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(attrBlock)) !== null) {
    attrs[m[1].toLowerCase()] = unquoteDotString(m[2]);
  }
  return attrs;
}

function mapShapeToTargetKind(shapeRaw?: string): { kind: BuildTargetKind; isExternal: boolean } {
  const shape = (shapeRaw ?? "").trim().toLowerCase();
  if (shape === "house" || shape === "invhouse") return { kind: "executable", isExternal: false };
  if (shape === "diamond") return { kind: "shared_lib", isExternal: false };
  if (shape === "octagon") return { kind: "static_lib", isExternal: false };
  if (shape === "pentagon") return { kind: "interface_lib", isExternal: false };
  if (shape === "doubleoctagon") return { kind: "module_lib", isExternal: false };
  if (shape === "hexagon" || shape === "tripleoctagon") return { kind: "object_lib", isExternal: false };
  if (shape === "box" || shape === "ellipse" || shape === "egg" || shape === "plaintext" || !shape) {
    return { kind: "external", isExternal: true };
  }
  return { kind: "external", isExternal: true };
}

function mapStyleToLinkType(styleRaw?: string): BuildLinkType {
  const style = (styleRaw ?? "").trim().toLowerCase();
  if (style.includes("dotted")) return "private";
  if (style.includes("dashed")) return "interface";
  return "public";
}

/**
 * Zero-dependency parser for CMake `--graphviz=deps.dot` target dependency graphs.
 * Extracts real build targets (executables, shared/static/interface/object/external libs)
 * and their PUBLIC / PRIVATE / INTERFACE link edges while ignoring legend subgraphs.
 */
export function parseCmakeDot(dotContent: string): ParsedCmakeDotGraph {
  const withoutBlockComments = dotContent.replace(/\/\*[\s\S]*?\*\//g, "");
  const cleaned = stripLegendSubgraph(withoutBlockComments);

  const targetsById = new Map<string, ParsedBuildTarget>();
  const edges: ParsedBuildEdge[] = [];
  const edgeDedup = new Set<string>();

  const edgeRe = /^\s*("(?:\\.|[^"\\])*"|[A-Za-z0-9_.:/-]+)\s*->\s*("(?:\\.|[^"\\])*"|[A-Za-z0-9_.:/-]+)\s*(?:\[([\s\S]*?)\])?\s*;?\s*$/;
  const nodeRe = /^\s*("(?:\\.|[^"\\])*"|[A-Za-z0-9_.:/-]+)\s*\[([\s\S]*?)\]\s*;?\s*$/;

  // Join multi-line bracketed `[...]` statements while respecting quoted strings
  const logicalLines: string[] = [];
  let acc = "";
  let bracketDepth = 0;
  let inStr = false;
  for (const rawLine of cleaned.split(/\r?\n/)) {
    let part = rawLine.trim();
    if (!part && bracketDepth === 0) continue;
    if (bracketDepth === 0 && (part.startsWith("//") || part.startsWith("#"))) continue;
    if (!inStr) {
      const commentIdx = part.indexOf("//");
      if (commentIdx >= 0) {
        const before = part.slice(0, commentIdx);
        const quoteCount = (before.match(/(?<!\\)"/g) || []).length;
        if (quoteCount % 2 === 0) part = before.trim();
      }
    }
    if (!part) continue;
    acc = acc ? `${acc} ${part}` : part;
    for (let i = 0; i < part.length; i++) {
      const ch = part[i];
      if (ch === '"' && part[i - 1] !== "\\") inStr = !inStr;
      else if (!inStr && ch === "[") bracketDepth += 1;
      else if (!inStr && ch === "]" && bracketDepth > 0) bracketDepth -= 1;
    }
    if (bracketDepth === 0 && !inStr) {
      logicalLines.push(acc);
      acc = "";
    }
  }
  if (acc) logicalLines.push(acc);

  for (const line of logicalLines) {
    if (!line) continue;
    if (/^(?:strict\s+)?(?:di)?graph\b/i.test(line)) continue;
    if (/^(?:subgraph|node|edge|graph)\s*[\[{]/i.test(line)) continue;
    if (line === "{" || line === "}") continue;

    const edgeMatch = edgeRe.exec(line);
    if (edgeMatch) {
      const sourceId = unquoteDotString(edgeMatch[1]);
      const targetId = unquoteDotString(edgeMatch[2]);
      if (
        !sourceId ||
        !targetId ||
        sourceId === targetId ||
        sourceId.startsWith("legendNode") ||
        targetId.startsWith("legendNode")
      ) {
        continue;
      }
      const attrs = edgeMatch[3] ? parseDotAttrs(edgeMatch[3]) : {};
      const linkType = mapStyleToLinkType(attrs.style);
      const dedupKey = `${sourceId}\0${targetId}\0${linkType}`;
      if (!edgeDedup.has(dedupKey)) {
        edgeDedup.add(dedupKey);
        edges.push({ sourceId, targetId, linkType });
      }
      continue;
    }

    const nodeMatch = nodeRe.exec(line);
    if (nodeMatch) {
      const nodeId = unquoteDotString(nodeMatch[1]);
      if (!nodeId || nodeId.startsWith("legendNode")) continue;
      const lowerId = nodeId.toLowerCase();
      if (lowerId === "node" || lowerId === "edge" || lowerId === "graph") continue;

      const attrs = parseDotAttrs(nodeMatch[2]);
      // CMake often formats labels as "targetName\n(alias::name)" -> keep primary target name clean
      const rawLabel = attrs.label || nodeId;
      const primaryName = rawLabel.split(/\r?\n/)[0]?.trim() || nodeId;
      const { kind, isExternal } = mapShapeToTargetKind(attrs.shape);
      targetsById.set(nodeId, {
        nodeId,
        name: primaryName,
        kind,
        isExternal,
      });
    }
  }

  // Ensure any edge endpoint without an explicit node declaration is represented as external
  for (const e of edges) {
    if (!targetsById.has(e.sourceId)) {
      targetsById.set(e.sourceId, {
        nodeId: e.sourceId,
        name: e.sourceId,
        kind: "external",
        isExternal: true,
      });
    }
    if (!targetsById.has(e.targetId)) {
      targetsById.set(e.targetId, {
        nodeId: e.targetId,
        name: e.targetId,
        kind: "external",
        isExternal: true,
      });
    }
  }

  return {
    targets: [...targetsById.values()],
    edges,
  };
}

/**
 * Picks the master CMake Graphviz `.dot` file while rejecting per-target split files
 * (`deps.dot.<target>`, `*.dependers`) and third_party/test noise.
 */
export function pickBestDepsDotCandidate(
  candidates: DepsDotCandidate[],
  opts: { variant?: string; moduleName?: string; preferDir?: string } = {}
): string | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  const variantLower = (opts.variant ?? "").trim().toLowerCase();
  const moduleLower = (opts.moduleName ?? "").trim().toLowerCase();
  const preferNorm = opts.preferDir ? path.posix.normalize(opts.preferDir).replace(/\/+$/, "") : "";

  let best: DepsDotCandidate | undefined;
  let bestScore = -Infinity;

  for (const cand of candidates) {
    const norm = path.posix.normalize(cand.path);
    const base = path.posix.basename(norm).toLowerCase();
    // Strictly require a `.dot` extension (excludes `deps.dot.<target>` and `*.dependers`)
    if (!base.endsWith(".dot")) continue;
    if (base.endsWith(".dependers.dot")) continue;

    const segments = norm.toLowerCase().split("/").filter(Boolean);
    const isNoise = segments.some((s) => NOISE_SEGMENTS.has(s));

    let score = isNoise ? 0 : 1000;
    if (base === "deps.dot" || base === "graphviz.dot" || base === "targets.dot") {
      score += 400;
    } else if (base.includes("deps") || base.includes("graphviz")) {
      score += 150;
    }
    if (preferNorm && (norm.startsWith(`${preferNorm}/`) || norm === preferNorm)) {
      score += 300;
    }
    if (moduleLower && segments.some((s) => s === moduleLower || s.includes(moduleLower))) {
      score += 200;
    }
    if (
      variantLower &&
      variantLower !== "default" &&
      segments.some((s) => s === variantLower || s.includes(variantLower))
    ) {
      score += 180;
    }

    if (score > bestScore || (score === bestScore && best && cand.mtime > best.mtime)) {
      bestScore = score;
      best = cand;
    }
  }

  return best?.path;
}
