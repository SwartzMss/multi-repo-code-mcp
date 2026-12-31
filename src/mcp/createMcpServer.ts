import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { AuditLogger } from "../auth/audit.js";
import { assertRepoAccess, resolveAuthorizedRepos } from "../auth/authService.js";
import type { LruCache } from "../cache/lruCache.js";
import type { BuildDepsStore } from "../code/buildDepsStore.js";
import type { CallGraphStore } from "../code/callGraph.js";
import {
  buildCompactRepoTree,
  findCppPairedFile,
  readSafeRepoFileTextAsync,
  resolveSafeRepoPath,
  sliceTextLines,
} from "../code/fsGuard.js";
import {
  buildCompactTreeFromGitRefAsync,
  findCppPairedFileAtRefAsync,
  hasGitRepo,
  readGitFileAtRefAsync,
  resolveGitRefAsync,
  resolveTrackedBranchesAsync,
  sanitizeGitRelPath,
} from "../code/gitObjects.js";
import { getGitBlame, getGitDiff, getGitLog } from "../code/gitTools.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { ScipIndexStore } from "../code/scipStore.js";
import { extractSymbolsFromContent } from "../code/symbols.js";
import type { MetricsRegistry } from "../http/metrics.js";
import type { SearchService } from "../search/searchService.js";
import type { RefreshManager } from "../sync/refreshManager.js";
import type { AuthContext, SymbolEntry } from "../types.js";

export interface McpServerDeps {
  registry: RepoRegistry;
  searchService: SearchService;
  audit: AuditLogger;
  maxReadLines: number;
  scipStore?: ScipIndexStore;
  callGraphStore?: CallGraphStore;
  buildDepsStore?: BuildDepsStore;
  refreshManager?: RefreshManager;
  metrics?: MetricsRegistry;
  contentCache?: LruCache<unknown>;
}

function getAuthContext(authInfo?: AuthInfo): AuthContext | undefined {
  return authInfo?.extra?.authContext as AuthContext | undefined;
}

function isImmutableSha(sha: string | undefined): boolean {
  return Boolean(sha && sha !== "local" && sha !== "unknown" && sha !== "not-synced");
}

function jsonContent(data: unknown) {
  return {
    content: [{ type: "text" as const, text: JSON.stringify(data, null, 2) }],
  };
}

function errorContent(message: string) {
  return {
    isError: true as const,
    content: [{ type: "text" as const, text: message }],
  };
}

export function createCodeMcpServer(deps: McpServerDeps): McpServer {
  const server = new McpServer({
    name: "multi-repo-code-mcp",
    version: "0.1.0",
  });

  // 1. list_repos (fully async, TTL-cached Git metadata & branch counts)
  server.registerTool(
    "list_repos",
    {
      title: "List Authorized Repositories",
      description:
        "List repositories the authenticated user can read, including branch counts, default/tracked branches, HEAD commit SHAs, SCIP status, and code knowledge refresh state.",
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe("Optional substring filter matched against repo id, description, or language"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        const allowedIds = resolveAuthorizedRepos(auth);
        const q = query?.trim().toLowerCase();

        const metas = (
          await Promise.all(allowedIds.map((id) => deps.registry.getMetadataAsync(id)))
        )
          .filter((m): m is NonNullable<typeof m> => Boolean(m))
          .filter((m) => {
            if (!q) return true;
            return (
              m.id.toLowerCase().includes(q) ||
              (m.description ?? "").toLowerCase().includes(q) ||
              (m.languages ?? []).some((l) => l.toLowerCase().includes(q))
            );
          });

        const repos = await Promise.all(
          metas.map(async (m) => {
            const indexedBranches = deps.callGraphStore?.getRepoBranchSummaries(m.id) ?? [];
            const gitBranches = m.exists ? await deps.registry.getBranchesAsync(m.id) : [];
            const latestJob = deps.refreshManager?.getLatestJob(m.id);

            return {
              id: m.id,
              provider: m.provider,
              defaultBranch: m.defaultBranch ?? "main",
              trackedBranches: m.trackedBranches ?? [m.defaultBranch ?? "main"],
              headSha: m.headSha,
              synced: m.exists,
              hasScipIndex: deps.scipStore?.hasIndex(m.id) ?? false,
              scipVariants: deps.scipStore?.listRepoVariants(m.id) ?? [],
              branchCount: Math.max(gitBranches.length, indexedBranches.length),
              indexedBranches: indexedBranches.map((b) => ({
                branch: b.branch,
                headSha: b.headSha,
                symbolCount: b.symbolCount,
                callEdgeCount: b.callEdgeCount,
                indexedAt: b.indexedAt,
              })),
              refreshStatus: latestJob
                ? { state: latestJob.state, percent: latestJob.percent, step: latestJob.currentStep }
                : undefined,
              languages: m.languages ?? [],
              description: m.description ?? "",
              wikiUrl: m.wikiUrl,
            };
          })
        );

        deps.audit.log(auth, "list_repos", repos.map((r) => r.id), true, Date.now() - start, repos.length);
        deps.metrics?.recordToolCall("list_repos", true, Date.now() - start);
        return jsonContent({ count: repos.length, repos });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "list_repos", [], false, Date.now() - start, 0, { error: msg });
        deps.metrics?.recordToolCall("list_repos", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 2. list_branches (async, includes per-branch SCIP & call-graph index status)
  server.registerTool(
    "list_branches",
    {
      title: "List Repository Branches",
      description:
        "List available Git branches and indexed code-knowledge/SCIP/call-graph status for an authorized repository.",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID, e.g. trade/order-service"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta || !meta.exists) {
          throw new Error("Repository not synced locally yet");
        }

        const [gitBranches, trackedList] = await Promise.all([
          deps.registry.getBranchesAsync(meta.id),
          resolveTrackedBranchesAsync(meta.absPath, meta.defaultBranch, meta.trackedBranches),
        ]);
        const trackedSet = new Set(trackedList.map((b) => b.name));
        const indexedByName = new Map(
          (deps.callGraphStore?.getRepoBranchSummaries(meta.id) ?? []).map((s) => [s.branch, s])
        );

        const branches = gitBranches.map((b) => {
          const idx = indexedByName.get(b.name);
          return {
            name: b.name,
            sha: b.sha,
            date: b.date,
            subject: b.subject,
            isDefault: b.isDefault,
            isTracked: trackedSet.has(b.name),
            knowledgeIndexed: Boolean(idx),
            scipIndexed: deps.scipStore?.hasIndex(meta.id, b.name) ?? false,
            scipVariants: deps.scipStore?.listRepoVariants(meta.id, b.name) ?? [],
            fileCount: idx?.fileCount,
            symbolCount: idx?.symbolCount,
            callEdgeCount: idx?.callEdgeCount,
            indexedAt: idx?.indexedAt,
          };
        });

        deps.audit.log(auth, "list_branches", [repo], true, Date.now() - start, branches.length);
        deps.metrics?.recordToolCall("list_branches", true, Date.now() - start);
        return jsonContent({
          repo: meta.id,
          defaultBranch: meta.defaultBranch ?? "main",
          branchCount: branches.length,
          branches,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "list_branches", [repo], false, Date.now() - start, 0, { error: msg });
        deps.metrics?.recordToolCall("list_branches", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 3. get_repo_tree (branch-aware + immutable SHA LRU cached)
  server.registerTool(
    "get_repo_tree",
    {
      title: "Get Compact Repository Tree",
      description:
        "Return a compact directory tree for a repository on its default branch or a specified branch (filters target/build/third_party and compresses single-child Java package paths).",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID, e.g. trade/order-service"),
        branch: z.string().optional().describe("Optional branch name or commit ref (defaults to defaultBranch)"),
        subdir: z.string().optional().describe("Optional relative subdirectory to inspect"),
        depth: z.number().int().min(1).max(8).optional().describe("Max depth (default 4)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, branch, subdir, depth }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta || !meta.exists) {
          throw new Error("Repository not synced locally yet");
        }

        const cleanSubdir = subdir ?? "";
        const maxDepth = depth ?? 4;
        let resolvedBranch = meta.defaultBranch ?? "main";
        let resolvedSha = meta.headSha;
        let gitRef: string | undefined;

        const isGit = hasGitRepo(meta.absPath);
        if (branch && isGit) {
          const refInfo = await resolveGitRefAsync(meta.absPath, branch);
          resolvedBranch = refInfo.branchName;
          resolvedSha = refInfo.sha;
          gitRef = refInfo.ref;
        } else if (isGit) {
          gitRef = "HEAD";
        }

        // Validate path boundary before cache lookup
        if (cleanSubdir) {
          if (gitRef) sanitizeGitRelPath(cleanSubdir);
          else resolveSafeRepoPath(meta.absPath, cleanSubdir);
        }

        const cacheKey = isImmutableSha(resolvedSha)
          ? `tree:${meta.id}:${resolvedSha}:${cleanSubdir}:${maxDepth}`
          : undefined;

        let tree = cacheKey ? (deps.contentCache?.get(cacheKey) as string[] | undefined) : undefined;
        if (!tree) {
          tree = gitRef
            ? await buildCompactTreeFromGitRefAsync(meta.absPath, gitRef, cleanSubdir, maxDepth)
            : buildCompactRepoTree(meta.absPath, cleanSubdir, maxDepth);
          if (cacheKey) {
            deps.contentCache?.set(cacheKey, tree);
          }
        }

        deps.audit.log(auth, "get_repo_tree", [repo], true, Date.now() - start, tree.length, {
          branch: resolvedBranch,
          subdir,
        });
        deps.metrics?.recordToolCall("get_repo_tree", true, Date.now() - start);
        return jsonContent({
          repo: meta.id,
          branch: resolvedBranch,
          commitSha: resolvedSha,
          subdir: subdir ?? ".",
          tree,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "get_repo_tree", [repo], false, Date.now() - start, 0, {
          branch,
          error: msg,
        });
        deps.metrics?.recordToolCall("get_repo_tree", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 4. search_code (branch-aware Zoekt pushdown + async local git grep / rg)
  server.registerTool(
    "search_code",
    {
      title: "Search Code Across Authorized Repos",
      description:
        "Search source code across one or more authorized repositories (optionally scoped to a specific branch) using Zoekt with query-level ACL/branch pushdown or scoped local search.",
      inputSchema: {
        query: z.string().min(1).describe("Literal substring or regex query"),
        repos: z
          .array(z.string())
          .optional()
          .describe("Optional repo IDs to search; defaults to all repos the user can access"),
        branch: z
          .string()
          .optional()
          .describe("Optional branch name (e.g. release/2.4); defaults to each repo's defaultBranch"),
        fileGlob: z
          .string()
          .optional()
          .describe("Optional file glob filter, e.g. *.java, *.hpp, *.proto"),
        isRegex: z.boolean().optional().describe("Interpret query as regex (default false)"),
        maxResults: z.number().int().min(1).max(100).optional().describe("Max hits (default 30)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ query, repos, branch, fileGlob, isRegex, maxResults }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        const targetRepos = resolveAuthorizedRepos(auth, repos);
        const { backend, hits } = await deps.searchService.search({
          query,
          targetRepos,
          branch,
          fileGlob,
          isRegex,
          maxResults: maxResults ?? 30,
        });

        deps.audit.log(auth, "search_code", targetRepos, true, Date.now() - start, hits.length, {
          backend,
          branch,
          fileGlob,
          isRegex: Boolean(isRegex),
        });
        deps.metrics?.recordToolCall("search_code", true, Date.now() - start);
        return jsonContent({
          backend,
          branch: branch ?? "default",
          searchedRepos: targetRepos.length,
          count: hits.length,
          hits,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "search_code", repos ?? [], false, Date.now() - start, 0, {
          branch,
          error: msg,
        });
        deps.metrics?.recordToolCall("search_code", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 5. get_file_symbols (branch-aware, async I/O + immutable SHA LRU cached)
  server.registerTool(
    "get_file_symbols",
    {
      title: "Get File Symbol Outline",
      description:
        "Extract classes, interfaces, structs, namespaces, methods, functions, and line numbers from a file on the default or specified branch (with C++ paired .h/.cpp hint).",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID"),
        path: z.string().describe("Relative file path inside the repository"),
        branch: z.string().optional().describe("Optional branch name or commit ref"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, path: relPath, branch }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta || !meta.exists) {
          throw new Error("Repository not synced locally yet");
        }

        let resolvedBranch = meta.defaultBranch ?? "main";
        let resolvedSha = meta.headSha;
        let gitRef: string | undefined;

        if (branch && hasGitRepo(meta.absPath)) {
          const refInfo = await resolveGitRefAsync(meta.absPath, branch);
          resolvedBranch = refInfo.branchName;
          resolvedSha = refInfo.sha;
          gitRef = refInfo.ref;
        }

        // Enforce path security & sensitive file guard BEFORE cache lookup
        const safePath = gitRef
          ? sanitizeGitRelPath(relPath)
          : resolveSafeRepoPath(meta.absPath, relPath).normalizedRelPath;

        const cacheKey = isImmutableSha(resolvedSha)
          ? `sym:${meta.id}:${resolvedSha}:${safePath}`
          : undefined;

        type CachedSymResult = {
          repo: string;
          path: string;
          pairedCppFile?: string;
          symbols: SymbolEntry[];
        };

        let result = cacheKey
          ? (deps.contentCache?.get(cacheKey) as CachedSymResult | undefined)
          : undefined;

        if (!result) {
          if (gitRef) {
            const [content, pairedCppFile] = await Promise.all([
              readGitFileAtRefAsync(meta.absPath, gitRef, safePath),
              findCppPairedFileAtRefAsync(meta.absPath, gitRef, safePath),
            ]);
            result = {
              repo: meta.id,
              path: safePath,
              pairedCppFile,
              symbols: extractSymbolsFromContent(safePath, content),
            };
          } else {
            const { normalizedRelPath, raw } = await readSafeRepoFileTextAsync(
              meta.absPath,
              relPath
            );
            result = {
              repo: meta.id,
              path: normalizedRelPath,
              pairedCppFile: findCppPairedFile(meta.absPath, normalizedRelPath),
              symbols: extractSymbolsFromContent(normalizedRelPath, raw),
            };
          }
          if (cacheKey) {
            deps.contentCache?.set(cacheKey, result);
          }
        }

        deps.audit.log(auth, "get_file_symbols", [repo], true, Date.now() - start, result.symbols.length, {
          branch: resolvedBranch,
          path: result.path,
        });
        deps.metrics?.recordToolCall("get_file_symbols", true, Date.now() - start);
        return jsonContent({
          ...result,
          branch: resolvedBranch,
          commitSha: resolvedSha,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "get_file_symbols", [repo], false, Date.now() - start, 0, {
          branch,
          path: relPath,
          error: msg,
        });
        deps.metrics?.recordToolCall("get_file_symbols", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 6. find_symbol (SQLite WAL multi-branch & multi-platform SCIP L2 + platformMatrix + cross-repo linkage)
  server.registerTool(
    "find_symbol",
    {
      title: "Find Symbol Definitions or References",
      description:
        "Locate symbol definitions or usages across authorized repositories using multi-branch & multi-platform L2 SCIP (e.g. QNX / Android / T-Box). Returns platformMatrix showing which build variants compiled vs excluded the symbol, plus crossRepoSymbols linkage.",
      inputSchema: {
        symbol: z.string().min(1).describe("Symbol name, e.g. OrderService or EdgeProxy::handle"),
        repos: z
          .array(z.string())
          .optional()
          .describe("Optional repo IDs to scope the lookup; defaults to all authorized repos"),
        branch: z.string().optional().describe("Optional branch name for branch-scoped lookup"),
        variant: z
          .string()
          .optional()
          .describe("Optional build platform/variant filter (e.g. qnx, android, tbox); omit to compare across all indexed variants"),
        mode: z
          .enum(["definition", "references", "all"])
          .optional()
          .describe("Lookup mode (default: all)"),
        maxResults: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ symbol, repos, branch, variant, mode, maxResults }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        const targetRepos = resolveAuthorizedRepos(auth, repos);
        const lookupMode = mode ?? "all";
        const limit = maxResults ?? 30;

        // Multi-branch & multi-platform L2 SCIP query with platform compilation diff + cross-repo linkage
        const scipResult = deps.scipStore
          ? deps.scipStore.querySymbol(targetRepos, symbol, lookupMode, limit, {
              branch,
              variant,
              defaultBranches: deps.registry.getDefaultBranchMap(),
            })
          : {
              hits: [],
              coveredRepos: [],
              missingRepos: targetRepos,
              crossRepoSymbols: [],
              platformMatrix: [],
            };

        let fallbackBackend: string | undefined;
        let fallbackHits: Array<Record<string, unknown>> = [];
        const remaining = limit - scipResult.hits.length;
        if (scipResult.missingRepos.length > 0 && remaining > 0) {
          const escaped = symbol.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
          const query =
            lookupMode === "definition"
              ? `(class|interface|enum|struct|record|service|message|void|int|long|bool|auto|String|Result|Status)\\s+${escaped}\\b|\\b${escaped}\\s*\\(`
              : `\\b${escaped}\\b`;

          const searchRes = await deps.searchService.search({
            query,
            targetRepos: scipResult.missingRepos,
            branch,
            isRegex: true,
            maxResults: remaining,
          });
          fallbackBackend = searchRes.backend;
          fallbackHits = searchRes.hits.map((h) => ({ ...h, source: searchRes.backend }));
        }

        const combinedHits = [...scipResult.hits, ...fallbackHits];
        deps.audit.log(auth, "find_symbol", targetRepos, true, Date.now() - start, combinedHits.length, {
          symbol,
          branch,
          variant,
          mode: lookupMode,
          scipRepos: scipResult.coveredRepos.length,
          crossRepoLinks: scipResult.crossRepoSymbols.length,
          fallbackBackend,
        });
        deps.metrics?.recordToolCall("find_symbol", true, Date.now() - start);
        return jsonContent({
          symbol,
          branch: branch ?? "default",
          variant: variant ?? "all",
          mode: lookupMode,
          scipRepos: scipResult.coveredRepos,
          fallbackRepos: scipResult.missingRepos,
          platformMatrix: scipResult.platformMatrix,
          crossRepoSymbols: scipResult.crossRepoSymbols,
          fallbackBackend,
          count: combinedHits.length,
          hits: combinedHits,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "find_symbol", repos ?? [], false, Date.now() - start, 0, {
          symbol,
          branch,
          error: msg,
        });
        deps.metrics?.recordToolCall("find_symbol", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 7. get_call_graph (compiler-exact SCIP L2 preferred when indexed, with L1 SQLite WAL fallback)
  server.registerTool(
    "get_call_graph",
    {
      title: "Query Branch Call Graph & Dependencies",
      description:
        "Query incoming callers, outgoing callees, and file dependencies for a class/method/function on a specific branch of an authorized repository. Automatically uses compiler-exact SCIP L2 when indexed (supporting platform variants like qnx/android/tbox), falling back to L1 AST call graph.",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID"),
        symbol: z.string().min(1).describe("Method, function, or class name (e.g. createOrder or OrderService.createOrder)"),
        branch: z.string().optional().describe("Optional branch name (defaults to defaultBranch)"),
        variant: z
          .string()
          .optional()
          .describe("Optional SCIP platform/build variant (e.g. qnx, android, tbox)"),
        direction: z
          .enum(["callers", "callees", "both"])
          .optional()
          .describe("Graph traversal direction (default: both)"),
        maxResults: z.number().int().min(1).max(100).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, symbol, branch, variant, direction, maxResults }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta) {
          throw new Error("Repository not found");
        }
        const targetBranch = branch ?? meta.defaultBranch ?? "main";
        const dir = direction ?? "both";
        const limit = maxResults ?? 40;

        // 1. Prefer compiler-exact SCIP L2 call graph when indexed for (repo, branch[, variant])
        if (deps.scipStore?.hasIndex(meta.id, targetBranch, variant)) {
          const scipGraph = deps.scipStore.queryCallGraph(
            meta.id,
            targetBranch,
            symbol,
            dir,
            limit,
            variant
          );
          if (scipGraph) {
            deps.audit.log(
              auth,
              "get_call_graph",
              [repo],
              true,
              Date.now() - start,
              scipGraph.callers.length + scipGraph.callees.length,
              { symbol, branch: targetBranch, variant: scipGraph.variant, source: "scip", direction: dir }
            );
            deps.metrics?.recordToolCall("get_call_graph", true, Date.now() - start);
            return jsonContent(scipGraph);
          }
        }

        if (!meta.exists) {
          throw new Error("Repository not synced locally yet");
        }
        if (!deps.callGraphStore) {
          throw new Error("Call graph knowledge store is not enabled");
        }

        // 2. Fall back to L1 SQLite WAL call graph (auto-index asynchronously if needed)
        if (!deps.callGraphStore.hasSnapshot(meta.id, targetBranch)) {
          const refInfo = hasGitRepo(meta.absPath)
            ? await resolveGitRefAsync(meta.absPath, branch)
            : { ref: "HEAD", branchName: targetBranch, sha: meta.headSha };
          await deps.callGraphStore.indexBranchAsync(meta.id, meta.absPath, {
            name: targetBranch,
            sha: refInfo.sha,
            date: new Date().toISOString(),
            subject: "",
            isDefault: targetBranch === (meta.defaultBranch ?? "main"),
          });
        }

        const result = deps.callGraphStore.queryCallGraph(
          meta.id,
          targetBranch,
          symbol,
          dir,
          limit
        );
        if (!result) {
          throw new Error(`No call graph index found for ${meta.id}@${targetBranch}`);
        }

        const availableVariants = deps.scipStore?.listRepoVariants(meta.id, targetBranch) ?? [];
        deps.audit.log(
          auth,
          "get_call_graph",
          [repo],
          true,
          Date.now() - start,
          result.callers.length + result.callees.length,
          { symbol, branch: targetBranch, source: "l1", direction: dir }
        );
        deps.metrics?.recordToolCall("get_call_graph", true, Date.now() - start);
        return jsonContent({
          ...result,
          source: "l1",
          availableVariants,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "get_call_graph", [repo], false, Date.now() - start, 0, {
          symbol,
          branch,
          variant,
          error: msg,
        });
        deps.metrics?.recordToolCall("get_call_graph", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 8. read_file (branch-aware, async I/O + immutable (repo, sha, path) LRU cache)
  server.registerTool(
    "read_file",
    {
      title: "Read File Slice",
      description:
        "Read a line-bounded slice of a source file on the default or specified branch with exact repo@branch(sha):path#Lstart-Lend citation. Blocks sensitive files (.env, keys, secrets).",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID"),
        path: z.string().describe("Relative file path inside the repository"),
        branch: z.string().optional().describe("Optional branch name or commit ref"),
        startLine: z.number().int().min(1).optional().describe("1-based start line (default 1)"),
        endLine: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("1-based inclusive end line (capped by server MAX_READ_LINES)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, path: relPath, branch, startLine, endLine }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta || !meta.exists) {
          throw new Error("Repository not synced locally yet");
        }

        let resolvedBranch = meta.defaultBranch ?? "main";
        let resolvedSha = meta.headSha;
        let gitRef: string | undefined;

        if (branch && hasGitRepo(meta.absPath)) {
          const refInfo = await resolveGitRefAsync(meta.absPath, branch);
          resolvedBranch = refInfo.branchName;
          resolvedSha = refInfo.sha;
          gitRef = refInfo.ref;
        }

        // Enforce path traversal, symlink, and sensitive file guard BEFORE cache lookup
        const safePath = gitRef
          ? sanitizeGitRelPath(relPath)
          : resolveSafeRepoPath(meta.absPath, relPath).normalizedRelPath;

        const cacheKey = isImmutableSha(resolvedSha)
          ? `file:${meta.id}:${resolvedSha}:${safePath}`
          : undefined;

        let raw = cacheKey ? (deps.contentCache?.get(cacheKey) as string | undefined) : undefined;
        if (raw === undefined) {
          if (gitRef) {
            raw = await readGitFileAtRefAsync(meta.absPath, gitRef, safePath);
          } else {
            const loaded = await readSafeRepoFileTextAsync(meta.absPath, relPath);
            raw = loaded.raw;
          }
          if (cacheKey) {
            deps.contentCache?.set(cacheKey, raw, raw.length * 2);
          }
        }

        const slice = sliceTextLines(
          meta.id,
          resolvedSha,
          safePath,
          raw,
          startLine ?? 1,
          endLine,
          deps.maxReadLines,
          resolvedBranch
        );

        deps.audit.log(auth, "read_file", [repo], true, Date.now() - start, slice.endLine - slice.startLine + 1, {
          branch: slice.branch,
          path: slice.path,
          startLine: slice.startLine,
          endLine: slice.endLine,
        });
        deps.metrics?.recordToolCall("read_file", true, Date.now() - start);
        return jsonContent(slice);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "read_file", [repo], false, Date.now() - start, 0, {
          branch,
          path: relPath,
          error: msg,
        });
        deps.metrics?.recordToolCall("read_file", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 9. git_log (branch-aware, fully async)
  server.registerTool(
    "git_log",
    {
      title: "Inspect Recent Git History",
      description: "Return recent commits for a repository or file path on the default or specified branch.",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID"),
        branch: z.string().optional().describe("Optional branch name or commit ref"),
        path: z.string().optional().describe("Optional relative file or folder path"),
        limit: z.number().int().min(1).max(50).optional().describe("Number of commits (default 15)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, branch, path: relPath, limit }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta || !meta.exists) {
          throw new Error("Repository not synced locally yet");
        }
        const refInfo =
          branch && hasGitRepo(meta.absPath)
            ? await resolveGitRefAsync(meta.absPath, branch)
            : undefined;
        const commits = await getGitLog(meta.absPath, relPath, limit ?? 15, refInfo?.ref);
        deps.audit.log(auth, "git_log", [repo], true, Date.now() - start, commits.length, {
          branch: refInfo?.branchName ?? meta.defaultBranch,
          path: relPath,
        });
        deps.metrics?.recordToolCall("git_log", true, Date.now() - start);
        return jsonContent({
          repo: meta.id,
          branch: refInfo?.branchName ?? meta.defaultBranch ?? "main",
          path: relPath ?? ".",
          commits,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "git_log", [repo], false, Date.now() - start, 0, {
          branch,
          path: relPath,
          error: msg,
        });
        deps.metrics?.recordToolCall("git_log", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 10. git_blame (branch-aware, line-bounded porcelain blame with sensitive-file guard)
  server.registerTool(
    "git_blame",
    {
      title: "Inspect Line-Level Git Blame",
      description:
        "Show line-by-line commit SHA, author, timestamp, and commit summary for a line slice of a file on the default or specified branch.",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID"),
        path: z.string().describe("Relative file path inside the repository"),
        branch: z.string().optional().describe("Optional branch name or commit ref"),
        startLine: z.number().int().min(1).optional().describe("1-based start line (default 1)"),
        endLine: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe("1-based inclusive end line (capped at 200 lines per call)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, path: relPath, branch, startLine, endLine }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta || !meta.exists) {
          throw new Error("Repository not synced locally yet");
        }
        const blame = await getGitBlame(meta.absPath, relPath, {
          ref: branch,
          startLine,
          endLine,
        });
        deps.audit.log(auth, "git_blame", [repo], true, Date.now() - start, blame.lines.length, {
          branch: branch ?? meta.defaultBranch,
          path: blame.path,
          startLine: blame.startLine,
          endLine: blame.endLine,
        });
        deps.metrics?.recordToolCall("git_blame", true, Date.now() - start);
        return jsonContent({
          repo: meta.id,
          branch: branch ?? meta.defaultBranch ?? "main",
          ...blame,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "git_blame", [repo], false, Date.now() - start, 0, {
          branch,
          path: relPath,
          error: msg,
        });
        deps.metrics?.recordToolCall("git_blame", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 11. git_diff (branch/commit diff with sensitive-file redaction & shallow fallback)
  server.registerTool(
    "git_diff",
    {
      title: "Compare Git Branches or Commits",
      description:
        "Return changed file stats and unified diff between two branches/commits (e.g. main vs release/2.0, or HEAD~3 vs HEAD), or inspect the latest commit patch on a branch.",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID"),
        baseRef: z
          .string()
          .optional()
          .describe("Base branch or commit ref (e.g. main or HEAD~3; omit to diff headRef against its parent)"),
        headRef: z
          .string()
          .optional()
          .describe("Target branch or commit ref (defaults to HEAD)"),
        path: z.string().optional().describe("Optional relative file or directory path to scope the diff"),
        maxLines: z
          .number()
          .int()
          .min(20)
          .max(800)
          .optional()
          .describe("Maximum unified diff lines returned (default 300, max 800)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, baseRef, headRef, path: relPath, maxLines }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        const meta = await deps.registry.getMetadataAsync(repo);
        if (!meta || !meta.exists) {
          throw new Error("Repository not synced locally yet");
        }
        const diffResult = await getGitDiff(meta.absPath, {
          baseRef,
          headRef,
          relPath,
          maxLines,
        });
        deps.audit.log(auth, "git_diff", [repo], true, Date.now() - start, diffResult.totalFiles, {
          baseRef: diffResult.baseRef,
          headRef: diffResult.headRef,
          path: relPath,
        });
        deps.metrics?.recordToolCall("git_diff", true, Date.now() - start);
        return jsonContent({
          repo: meta.id,
          ...diffResult,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "git_diff", [repo], false, Date.now() - start, 0, {
          baseRef,
          headRef,
          path: relPath,
          error: msg,
        });
        deps.metrics?.recordToolCall("git_diff", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  // 12. get_build_deps (CMake target & library link dependency graph from deps.dot)
  server.registerTool(
    "get_build_deps",
    {
      title: "Query CMake Build Target Dependencies",
      description:
        "Inspect CMake build targets (executables, shared/static/interface/external libraries) and their PUBLIC/PRIVATE/INTERFACE link dependencies imported from CMake --graphviz (deps.dot). Omit target for a repo overview, or pass target to inspect direct links, transitive blast radius (dependents), and cross-platform link differences.",
      inputSchema: {
        repo: z.string().describe("Canonical repository ID"),
        branch: z.string().optional().describe("Optional branch name (defaults to default/latest indexed branch)"),
        variant: z.string().optional().describe("Optional platform/chip variant (e.g. 8797_qnx, android)"),
        target: z
          .string()
          .optional()
          .describe("Optional CMake target or library name to inspect dependencies and blast radius"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ repo, branch, variant, target }, extra) => {
      const start = Date.now();
      const auth = getAuthContext(extra.authInfo);
      try {
        assertRepoAccess(auth, repo);
        if (!deps.buildDepsStore) {
          throw new Error("Build dependency store is not enabled on this server");
        }
        const result = deps.buildDepsStore.queryTargetDeps(repo, { branch, variant, target });
        if (!result) {
          deps.audit.log(auth, "get_build_deps", [repo], true, Date.now() - start, 0, {
            branch,
            variant,
            target,
          });
          deps.metrics?.recordToolCall("get_build_deps", true, Date.now() - start);
          return jsonContent({
            repo,
            available: false,
            message:
              "No CMake deps.dot graph imported for this repository yet. Run a remote SCIP build on a CMake repo (auto-collected from deps.dot / CMakeCache.txt) or upload via POST /admin/build-deps/upload.",
          });
        }
        const count = result.target
          ? result.target.dependencies.length + result.target.dependents.length
          : result.totalTargets;
        deps.audit.log(auth, "get_build_deps", [repo], true, Date.now() - start, count, {
          branch: result.branch,
          variant: result.variant,
          target,
        });
        deps.metrics?.recordToolCall("get_build_deps", true, Date.now() - start);
        return jsonContent({ available: true, ...result });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        deps.audit.log(auth, "get_build_deps", [repo], false, Date.now() - start, 0, {
          branch,
          variant,
          target,
          error: msg,
        });
        deps.metrics?.recordToolCall("get_build_deps", false, Date.now() - start);
        return errorContent(msg);
      }
    }
  );

  return server;
}
