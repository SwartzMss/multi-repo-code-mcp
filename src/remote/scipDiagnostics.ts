import path from "node:path";
import type { RemoteScipFailedFile, RemoteScipMissingHeader } from "../types.js";

const NOISE_PATH_SEGMENTS = new Set([
  "third_party",
  "3rdparty",
  "vendor",
  "test",
  "tests",
  "unittest",
  "unittests",
  "ut",
  "benchmark",
  "benchmarks",
  "example",
  "examples",
  "mock",
  "mocks",
  "node_modules",
  ".git",
]);

export interface CompdbCandidateFile {
  path: string;
  mtime: number;
}

/**
 * Ranks discovered `compile_commands.json` candidates to avoid picking test/third_party files
 * or the wrong platform in multi-platform repositories, while preferring newest mtime on ties.
 */
export function pickBestCompdbCandidate(
  candidates: CompdbCandidateFile[],
  opts: { variant?: string; moduleName?: string; preferDir?: string } = {}
): string | undefined {
  if (!candidates || candidates.length === 0) return undefined;
  const variantLower = (opts.variant ?? "").trim().toLowerCase();
  const moduleLower = (opts.moduleName ?? "").trim().toLowerCase();
  const preferNorm = opts.preferDir ? path.posix.normalize(opts.preferDir).replace(/\/+$/, "") : "";

  let best: CompdbCandidateFile | undefined;
  let bestScore = -Infinity;

  for (const cand of candidates) {
    const norm = path.posix.normalize(cand.path);
    const segments = norm.toLowerCase().split("/").filter(Boolean);
    const isNoise = segments.some((s) => NOISE_PATH_SEGMENTS.has(s));

    let score = isNoise ? 0 : 1000;
    if (preferNorm && (norm.startsWith(`${preferNorm}/`) || norm === preferNorm)) {
      score += 300;
    }
    if (moduleLower && segments.some((s) => s === moduleLower || s.includes(moduleLower))) {
      score += 250;
    }
    if (
      variantLower &&
      variantLower !== "default" &&
      segments.some((s) => s === variantLower || s.includes(variantLower))
    ) {
      score += 200;
    }
    if (
      segments.some(
        (s) => s === "build" || s === "out" || s.startsWith("build_") || s.startsWith("build-")
      )
    ) {
      score += 20;
    }

    if (score > bestScore || (score === bestScore && best && cand.mtime > best.mtime)) {
      bestScore = score;
      best = cand;
    }
  }
  return best?.path;
}

export function parseFindCompdbLines(stdout: string): CompdbCandidateFile[] {
  const out: CompdbCandidateFile[] = [];
  const seen = new Set<string>();
  for (const raw of stdout.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\d+(?:\.\d+)?)\s+(\/.+)$/.exec(line);
    const filePath = m ? m[2].trim() : line.startsWith("/") ? line : "";
    const mtime = m ? Number(m[1]) || 0 : 0;
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    out.push({ path: filePath, mtime });
  }
  return out;
}

export interface ScipDiagnosticsSummary {
  totalCompileEntries?: number;
  failedFiles: RemoteScipFailedFile[];
  missingHeaders: RemoteScipMissingHeader[];
}

const ANSI_ESC_RE = /\x1b\[[0-9;]*[a-zA-Z]/g;
const CLANG_ERR_RE =
  /^([^\s:]+\.(?:c|cc|cpp|cxx|c\+\+|h|hh|hpp|hxx|mm)):(\d+)(?::\d+)?:\s*(?:fatal\s+)?error:\s*(.+)$/i;
const MISSING_HEADER_RE = /['"]([^'"]+)['"]\s+file not found/i;
const COMPDB_COUNT_RE = /处理条数:\s*(\d+)\s*\/\s*(\d+)/;

/**
 * Parses Clang / scip-clang stdout & stderr lines into structured failure summaries:
 * - failedFiles: per-file first error + error count (max 60 files)
 * - missingHeaders: missing `#include` headers ranked by frequency (max 25 headers)
 * - totalCompileEntries: parsed from summary lines when present
 */
export function parseScipDiagnostics(rawLines: string[]): ScipDiagnosticsSummary {
  let totalCompileEntries: number | undefined;
  const fileMap = new Map<string, RemoteScipFailedFile>();
  const headerMap = new Map<string, { count: number; files: Set<string> }>();

  for (const raw of rawLines) {
    const line = raw
      .replace(ANSI_ESC_RE, "")
      .replace(/^\[\d{2}:\d{2}:\d{2}\]\s*/, "")
      .replace(/^\[stderr\]\s*/, "")
      .trim();
    if (!line) continue;

    const countMatch = COMPDB_COUNT_RE.exec(line);
    if (countMatch) {
      totalCompileEntries = Number(countMatch[1]);
      continue;
    }

    const errMatch = CLANG_ERR_RE.exec(line);
    if (errMatch) {
      const file = errMatch[1].replace(/\\/g, "/");
      const lineNo = Number(errMatch[2]) || undefined;
      const reason = errMatch[3].trim().slice(0, 220);

      const existing = fileMap.get(file);
      if (existing) {
        existing.count += 1;
      } else {
        fileMap.set(file, { file, line: lineNo, reason, count: 1 });
      }

      const hdrMatch = MISSING_HEADER_RE.exec(reason);
      if (hdrMatch) {
        const hdr = hdrMatch[1].trim();
        const entry = headerMap.get(hdr) ?? { count: 0, files: new Set<string>() };
        entry.count += 1;
        if (entry.files.size < 5) entry.files.add(file);
        headerMap.set(hdr, entry);
      }
      continue;
    }

    const standaloneHdr = MISSING_HEADER_RE.exec(line);
    if (standaloneHdr) {
      const hdr = standaloneHdr[1].trim();
      const entry = headerMap.get(hdr) ?? { count: 0, files: new Set<string>() };
      entry.count += 1;
      headerMap.set(hdr, entry);
    }
  }

  const failedFiles = [...fileMap.values()]
    .sort((a, b) => b.count - a.count || a.file.localeCompare(b.file))
    .slice(0, 60);

  const missingHeaders: RemoteScipMissingHeader[] = [...headerMap.entries()]
    .map(([header, info]) => ({
      header,
      count: info.count,
      sampleFiles: [...info.files],
    }))
    .sort((a, b) => b.count - a.count || a.header.localeCompare(b.header))
    .slice(0, 25);

  return { totalCompileEntries, failedFiles, missingHeaders };
}
