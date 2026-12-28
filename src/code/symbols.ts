import fs from "node:fs";
import path from "node:path";
import type { SymbolEntry } from "../types.js";
import { findCppPairedFile, resolveSafeRepoPath } from "./fsGuard.js";

const JAVA_TYPE_RE =
  /^\s*(?:(?:public|protected|private|abstract|final|static|sealed|non-sealed)\s+)*(class|interface|enum|record)\s+([A-Za-z_]\w*)/;
const JAVA_METHOD_RE =
  /^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default)\s+)+(?:<[^>]+>\s+)?([\w<>\[\], ?.@]+)\s+([A-Za-z_]\w*)\s*\(([^)]*)\)/;
const JAVA_PACKAGE_RE = /^\s*package\s+([\w.]+)\s*;/;

const CPP_NAMESPACE_RE = /^\s*namespace\s+([A-Za-z_][\w:]*)\s*\{?/;
const CPP_TYPE_RE = /^\s*(?:template\s*<[^>]*>\s*)?(class|struct|enum(?:\s+class)?)\s+([A-Za-z_]\w*)/;
const CPP_MACRO_RE = /^\s*#\s*define\s+([A-Za-z_]\w*(?:\([^)]*\))?)/;
const CPP_FUNC_RE =
  /^\s*(?:(?:virtual|static|inline|constexpr|explicit|extern|friend)\s+)*(?:[\w:~<>]+[\s*&]+)+([A-Za-z_~][\w:~]*)\s*\(([^;{}]*)\)\s*(?:const\s*)?(?:noexcept\s*)?(?:override\s*)?(?:final\s*)?(?:\{|;|->)/;

const CPP_CONTROL_KEYWORDS = new Set(["if", "for", "while", "switch", "catch", "return", "sizeof"]);

/**
 * Extracts a fast, zero-compilation structural outline for Java, C/C++, Protobuf, and TypeScript/JS files.
 * Designed as the L1 outline layer (can be swapped/augmented with web-tree-sitter or SCIP per repo).
 */
export function extractSymbolsFromContent(filePath: string, content: string): SymbolEntry[] {
  const ext = path.extname(filePath).toLowerCase();
  const lines = content.split(/\r?\n/);

  if (ext === ".java") {
    return extractJavaSymbols(lines);
  }
  if ([".h", ".hpp", ".hh", ".hxx", ".cpp", ".cc", ".cxx", ".c"].includes(ext)) {
    return extractCppSymbols(lines);
  }
  if (ext === ".proto") {
    return extractProtoSymbols(lines);
  }
  return extractGenericSymbols(lines);
}

function extractJavaSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  let currentType: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      continue;
    }

    const pkgMatch = JAVA_PACKAGE_RE.exec(line);
    if (pkgMatch) {
      symbols.push({
        name: pkgMatch[1],
        kind: "package",
        line: i + 1,
        signature: trimmed,
      });
      continue;
    }

    const typeMatch = JAVA_TYPE_RE.exec(line);
    if (typeMatch) {
      const kind = typeMatch[1] === "record" ? "class" : (typeMatch[1] as "class" | "interface" | "enum");
      currentType = typeMatch[2];
      symbols.push({
        name: typeMatch[2],
        kind,
        line: i + 1,
        signature: trimmed.replace(/\s*\{\s*$/, ""),
      });
      // Also check for inline single-line methods declared after `{` on the same line
      const braceIdx = line.indexOf("{");
      if (braceIdx !== -1) {
        const rest = line.slice(braceIdx + 1);
        const inlineMethod = JAVA_METHOD_RE.exec(rest);
        if (inlineMethod && !CPP_CONTROL_KEYWORDS.has(inlineMethod[2])) {
          symbols.push({
            name: inlineMethod[2],
            kind: "method",
            line: i + 1,
            container: currentType,
            signature: rest.trim().replace(/\s*\{\s*$/, ""),
          });
        }
      }
      continue;
    }

    const methodMatch = JAVA_METHOD_RE.exec(line);
    if (methodMatch && !CPP_CONTROL_KEYWORDS.has(methodMatch[2])) {
      symbols.push({
        name: methodMatch[2],
        kind: "method",
        line: i + 1,
        container: currentType,
        signature: trimmed.replace(/\s*\{\s*$/, ""),
      });
    }
  }
  return symbols;
}

function extractCppSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  let currentContainer: string | undefined;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("//") || trimmed.startsWith("*") || trimmed.startsWith("/*")) {
      continue;
    }

    const nsMatch = CPP_NAMESPACE_RE.exec(line);
    if (nsMatch) {
      symbols.push({
        name: nsMatch[1],
        kind: "namespace",
        line: i + 1,
        signature: trimmed.replace(/\s*\{\s*$/, ""),
      });
      continue;
    }

    const macroMatch = CPP_MACRO_RE.exec(line);
    if (macroMatch) {
      symbols.push({
        name: macroMatch[1],
        kind: "macro",
        line: i + 1,
        signature: trimmed.slice(0, 120),
      });
      continue;
    }

    const typeMatch = CPP_TYPE_RE.exec(line);
    if (typeMatch && !trimmed.endsWith(";")) {
      const rawKind = typeMatch[1];
      const kind = rawKind.startsWith("enum")
        ? "enum"
        : rawKind === "struct"
          ? "struct"
          : "class";
      currentContainer = typeMatch[2];
      symbols.push({
        name: typeMatch[2],
        kind,
        line: i + 1,
        signature: trimmed.replace(/\s*\{\s*$/, ""),
      });
      continue;
    }

    const funcMatch = CPP_FUNC_RE.exec(line);
    if (funcMatch) {
      const name = funcMatch[1];
      const shortName = name.includes("::") ? name.split("::").pop()! : name;
      if (!CPP_CONTROL_KEYWORDS.has(shortName)) {
        symbols.push({
          name,
          kind: name.includes("::") || currentContainer ? "method" : "function",
          line: i + 1,
          container: name.includes("::") ? name.split("::").slice(0, -1).join("::") : currentContainer,
          signature: trimmed.replace(/\s*\{\s*$/, ""),
        });
      }
    }
  }
  return symbols;
}

function extractProtoSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const re = /^\s*(package|service|message|enum|rpc)\s+([A-Za-z_][\w.]*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const kw = m[1];
    const kind =
      kw === "package"
        ? "package"
        : kw === "service"
          ? "interface"
          : kw === "enum"
            ? "enum"
            : kw === "rpc"
              ? "method"
              : "struct";
    symbols.push({
      name: m[2],
      kind,
      line: i + 1,
      signature: lines[i].trim().replace(/\s*\{\s*$/, ""),
    });
  }
  return symbols;
}

function extractGenericSymbols(lines: string[]): SymbolEntry[] {
  const symbols: SymbolEntry[] = [];
  const re =
    /^\s*(?:export\s+)?(?:async\s+)?(class|interface|function|type|enum)\s+([A-Za-z_]\w*)/;
  for (let i = 0; i < lines.length; i++) {
    const m = re.exec(lines[i]);
    if (!m) continue;
    const kind =
      m[1] === "function"
        ? "function"
        : m[1] === "interface"
          ? "interface"
          : m[1] === "enum"
            ? "enum"
            : "class";
    symbols.push({
      name: m[2],
      kind,
      line: i + 1,
      signature: lines[i].trim().replace(/\s*\{\s*$/, ""),
    });
  }
  return symbols;
}

export interface FileSymbolsResult {
  repo: string;
  path: string;
  pairedCppFile?: string;
  symbols: SymbolEntry[];
}

export function getFileSymbols(
  repoId: string,
  repoRoot: string,
  relPath: string
): FileSymbolsResult {
  const { absPath, normalizedRelPath } = resolveSafeRepoPath(repoRoot, relPath);
  if (!fs.existsSync(absPath) || !fs.statSync(absPath).isFile()) {
    throw new Error(`File not found: ${normalizedRelPath}`);
  }
  const content = fs.readFileSync(absPath, "utf8");
  return {
    repo: repoId,
    path: normalizedRelPath,
    pairedCppFile: findCppPairedFile(repoRoot, normalizedRelPath),
    symbols: extractSymbolsFromContent(normalizedRelPath, content),
  };
}
