import express, { type Express, type Request, type Response } from "express";
import {
  clearAdminSessionCookie,
  createSignedSessionToken,
  resolveWebSession,
  safeTextEqual,
  setAdminSessionCookie,
} from "../../auth/adminSession.js";
import {
  readSafeRepoFileTextAsync,
  resolveSafeRepoPath,
  sliceTextLines,
} from "../../code/fsGuard.js";
import {
  hasGitRepo,
  readGitFileAtRefAsync,
  resolveGitRefAsync,
  resolveTrackedBranchesAsync,
  sanitizeGitRelPath,
} from "../../code/gitObjects.js";
import type { RefreshJobProgress, RemoteScipJob } from "../../types.js";
import { renderAdminUiHtml, resolvePortalPublicDir } from "../adminUi.js";
import { resolveEffectiveGitlabUrl, type RouteContext } from "./routeContext.js";

/**
 * Registers Portal UI static assets, Guest/Admin session auth, cross-repo search & snippet viewer,
 * overview dashboard metrics, interactive knowledge graph, SSE live updates, and audit log endpoints.
 */
export function registerPortalRoutes(app: Express, ctx: RouteContext): void {
  const { deps, metrics, loginLimiter, tokenTestLimiter, getClientIp, requireAdmin } = ctx;

  // --- Built-in Code MCP Web Service Portal (Guest Read-Only + Admin Console) ---
  app.use(
    "/assets",
    express.static(resolvePortalPublicDir(), {
      index: false,
      etag: true,
      maxAge: 0,
      setHeaders: (res) => {
        res.setHeader("Cache-Control", "no-cache");
      },
    })
  );
  const servePortalHtml = (_req: Request, res: Response) => {
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.send(renderAdminUiHtml());
  };
  app.get("/", servePortalHtml);
  app.get("/admin", servePortalHtml);

  // Web session inspection & login / logout (HttpOnly signed HMAC cookie)
  app.get("/api/auth/me", (req: Request, res: Response) => {
    const session = resolveWebSession(req, deps.config);
    const isAdmin = session.role === "admin";
    res.json({
      role: session.role,
      username: session.username,
      authEnabled: deps.config.adminAuthEnabled,
      usingDefaultPassword: isAdmin ? deps.config.usingDefaultAdminPassword : false,
      authProviders: deps.config.authProviders,
      gitlabUrl: deps.config.gitlabUrl,
    });
  });

  app.post("/api/auth/login", (req: Request, res: Response) => {
    if (!deps.config.adminPassword) {
      res.status(400).json({ error: "服务端未启用管理员账号密码登录" });
      return;
    }

    const ip = getClientIp(req);
    const limit = loginLimiter.check(ip);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      res.status(429).json({
        error: `登录尝试过于频繁，请 ${limit.retryAfterSec} 秒后重试`,
      });
      return;
    }

    const body = req.body as { username?: string; password?: string };
    const username = typeof body?.username === "string" ? body.username.trim() : "";
    const password = typeof body?.password === "string" ? body.password : "";

    if (
      !username ||
      !password ||
      !safeTextEqual(username, deps.config.adminUsername) ||
      !safeTextEqual(password, deps.config.adminPassword)
    ) {
      loginLimiter.record(ip);
      res.status(401).json({ error: "管理员用户名或密码错误" });
      return;
    }

    loginLimiter.reset(ip);
    const token = createSignedSessionToken(deps.config.adminUsername, deps.config.adminSessionSecret);
    setAdminSessionCookie(req, res, token);
    res.json({
      ok: true,
      role: "admin",
      username: deps.config.adminUsername,
      usingDefaultPassword: deps.config.usingDefaultAdminPassword,
    });
  });

  app.post("/api/auth/logout", (_req: Request, res: Response) => {
    clearAdminSessionCookie(res);
    res.json({ ok: true, role: "guest" });
  });

  // Self-service MCP Token permission checker for engineers (never persists or logs the raw token)
  app.post("/api/mcp/test-token", async (req: Request, res: Response) => {
    const ip = getClientIp(req);
    const limit = tokenTestLimiter.check(ip);
    if (!limit.allowed) {
      res.setHeader("Retry-After", String(limit.retryAfterSec));
      res.status(429).json({
        ok: false,
        error: `检测过于频繁，请 ${limit.retryAfterSec} 秒后重试`,
      });
      return;
    }
    tokenTestLimiter.record(ip);

    const body = req.body as { token?: string };
    const rawHeader = req.headers.authorization;
    const headerToken =
      typeof rawHeader === "string" && rawHeader.startsWith("Bearer ")
        ? rawHeader.slice(7).trim()
        : "";
    const token = (typeof body?.token === "string" ? body.token.trim() : "") || headerToken;

    if (!token) {
      res.status(400).json({ ok: false, error: "请先粘贴您的个人访问令牌（GitLab PAT 或静态 Token）" });
      return;
    }

    const identity = await deps.authService.authenticate(token);
    if (!identity) {
      res.status(401).json({
        ok: false,
        error: "Token 鉴权未通过：请确认 Token 未过期、具备只读 API 权限（如 GitLab read_api），并与当前服务配置的认证源匹配",
      });
      return;
    }

    const enabledRepos = deps.registry.getAllConfigs().filter((r) => r.enabled !== false);
    const allowedRepos = enabledRepos
      .filter((r) => identity.allowedRepos.has(r.id))
      .map((r) => r.id)
      .sort();

    res.json({
      ok: true,
      userId: identity.userId,
      username: identity.username,
      provider: identity.provider,
      allowedCount: allowedRepos.length,
      totalRepos: enabledRepos.length,
      deniedCount: Math.max(0, enabledRepos.length - allowedRepos.length),
      allowedRepos,
    });
  });

  // Portal Read-Only Cross-Repo Symbol & Code Search + Cross-Platform Compilation Diff Matrix
  app.get("/api/portal/search", async (req: Request, res: Response) => {
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    if (!q || q.length > 200) {
      res.status(400).json({ error: "请输入有效的搜索关键词或符号名（1~200 字符）" });
      return;
    }

    const mode = req.query.mode === "code" ? "code" : "symbol";
    const repoFilter = typeof req.query.repo === "string" ? req.query.repo.trim() : "";
    const branch =
      typeof req.query.branch === "string" && req.query.branch.trim()
        ? req.query.branch.trim()
        : undefined;
    const variant =
      typeof req.query.variant === "string" && req.query.variant.trim()
        ? req.query.variant.trim()
        : undefined;
    const symModeRaw = typeof req.query.symbolMode === "string" ? req.query.symbolMode : "all";
    const symbolMode: "definition" | "references" | "all" =
      symModeRaw === "definition" || symModeRaw === "references" ? symModeRaw : "all";
    const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 40;
    const limit = Number.isFinite(rawLimit) ? Math.max(5, Math.min(Math.floor(rawLimit), 80)) : 40;

    const allEnabled = deps.registry.getAllConfigs().filter((r) => r.enabled !== false);
    let targetRepos: string[];
    if (repoFilter) {
      if (!deps.registry.getConfig(repoFilter)) {
        res.status(400).json({ error: `未知仓库: ${repoFilter}` });
        return;
      }
      targetRepos = [repoFilter];
    } else {
      targetRepos = allEnabled.map((r) => r.id);
    }

    if (targetRepos.length === 0) {
      res.json({
        ok: true,
        mode,
        query: q,
        totalRepos: 0,
        scipRepos: [],
        fallbackRepos: [],
        platformMatrix: [],
        crossRepoSymbols: [],
        count: 0,
        hits: [],
      });
      return;
    }

    try {
      if (mode === "code") {
        const searchRes = await deps.searchService.search({
          query: q,
          targetRepos,
          branch,
          isRegex: false,
          maxResults: limit,
        });
        res.json({
          ok: true,
          mode: "code",
          query: q,
          totalRepos: targetRepos.length,
          backend: searchRes.backend,
          scipRepos: [],
          fallbackRepos: targetRepos,
          platformMatrix: [],
          crossRepoSymbols: [],
          count: searchRes.hits.length,
          hits: searchRes.hits.map((h) => ({ ...h, source: searchRes.backend })),
        });
        return;
      }

      const scipResult = deps.scipStore
        ? deps.scipStore.querySymbol(targetRepos, q, symbolMode, limit, {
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
        const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const regexQuery =
          symbolMode === "definition"
            ? `(class|interface|enum|struct|record|service|message|void|int|long|bool|auto|String|Result|Status)\\s+${escaped}\\b|\\b${escaped}\\s*\\(`
            : `\\b${escaped}\\b`;
        const searchRes = await deps.searchService.search({
          query: regexQuery,
          targetRepos: scipResult.missingRepos,
          branch,
          isRegex: true,
          maxResults: remaining,
        });
        fallbackBackend = searchRes.backend;
        fallbackHits = searchRes.hits.map((h) => ({ ...h, source: searchRes.backend }));
      }

      const combinedHits = [...scipResult.hits, ...fallbackHits];
      res.json({
        ok: true,
        mode: "symbol",
        query: q,
        totalRepos: targetRepos.length,
        backend: fallbackBackend ?? "scip",
        scipRepos: scipResult.coveredRepos,
        fallbackRepos: scipResult.missingRepos,
        platformMatrix: scipResult.platformMatrix,
        crossRepoSymbols: scipResult.crossRepoSymbols,
        count: combinedHits.length,
        hits: combinedHits,
      });
    } catch (err) {
      res.status(500).json({
        error: err instanceof Error ? err.message : "搜索失败",
      });
    }
  });

  // Portal Read-Only Source Snippet Viewer (strict path traversal & sensitive file guard + LRU cache)
  app.get("/api/portal/snippet", async (req: Request, res: Response) => {
    const repoId = typeof req.query.repo === "string" ? req.query.repo.trim() : "";
    const relPath = typeof req.query.path === "string" ? req.query.path.trim() : "";
    const branch =
      typeof req.query.branch === "string" && req.query.branch.trim()
        ? req.query.branch.trim()
        : undefined;
    const rawLine = typeof req.query.line === "string" ? Number(req.query.line) : 1;
    const highlightLine = Number.isFinite(rawLine) ? Math.max(1, Math.floor(rawLine)) : 1;
    const rawCtx = typeof req.query.context === "string" ? Number(req.query.context) : 15;
    const context = Number.isFinite(rawCtx) ? Math.max(5, Math.min(Math.floor(rawCtx), 60)) : 15;

    if (!repoId || !relPath) {
      res.status(400).json({ error: "缺少 repo 或 path 参数" });
      return;
    }

    try {
      const meta = await deps.registry.getMetadataAsync(repoId);
      if (!meta || !meta.exists) {
        res.status(404).json({ error: "仓库不存在或尚未同步到本地" });
        return;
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

      const safePath = gitRef
        ? sanitizeGitRelPath(relPath)
        : resolveSafeRepoPath(meta.absPath, relPath).normalizedRelPath;

      const cacheKey =
        resolvedSha && resolvedSha !== "local" && resolvedSha !== "unknown" && resolvedSha !== "not-synced"
          ? `file:${meta.id}:${resolvedSha}:${safePath}`
          : undefined;

      let raw = cacheKey ? (deps.contentCache?.get(cacheKey) as string | undefined) : undefined;
      if (raw === undefined) {
        if (gitRef) {
          raw = await readGitFileAtRefAsync(meta.absPath, gitRef, safePath);
        } else {
          raw = (await readSafeRepoFileTextAsync(meta.absPath, relPath)).raw;
        }
        if (cacheKey) {
          deps.contentCache?.set(cacheKey, raw, raw.length * 2);
        }
      }

      const startLine = Math.max(1, highlightLine - context);
      const endLine = highlightLine + context;
      const slice = sliceTextLines(
        meta.id,
        resolvedSha,
        safePath,
        raw,
        startLine,
        endLine,
        Math.min(deps.config.maxReadLines, 150),
        resolvedBranch
      );

      const allRawLines = raw.split(/\r?\n/);
      const lines = allRawLines.slice(slice.startLine - 1, slice.endLine).map((text, idx) => ({
        num: slice.startLine + idx,
        text,
      }));

      res.json({
        ok: true,
        repo: meta.id,
        branch: resolvedBranch,
        commitSha: resolvedSha,
        path: safePath,
        citation: slice.citation,
        startLine: slice.startLine,
        endLine: slice.endLine,
        highlightLine,
        totalLines: slice.totalLines,
        lines,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : "读取源码失败";
      res.status(msg.includes("Access blocked") || msg.includes("Invalid path") ? 403 : 400).json({
        error: msg,
      });
    }
  });

  // Admin-only dedicated audit log endpoint
  app.get("/admin/api/audit", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    res.json({ audit: deps.audit.getRecent(200) });
  });

  // Live overview for Portal UI (Guest gets read-only overview without audit logs; Admin gets full data)
  app.get("/admin/api/overview", async (req: Request, res: Response) => {
    const session = resolveWebSession(req, deps.config);
    const isAdmin = session.role === "admin";
    const configs = deps.registry.getAllConfigs().sort((a, b) => a.id.localeCompare(b.id));
    const repos = await Promise.all(
      configs.map(async (cfg) => {
        const meta = (await deps.registry.getMetadataAsync(cfg.id))!;
        const [gitBranches, trackedList] = meta.exists
          ? await Promise.all([
              deps.registry.getBranchesAsync(cfg.id),
              resolveTrackedBranchesAsync(meta.absPath, meta.defaultBranch, meta.trackedBranches),
            ])
          : [[], []];
        const trackedSet = new Set(
          meta.exists
            ? trackedList.map((b) => b.name)
            : meta.trackedBranches && meta.trackedBranches.length > 0
              ? meta.trackedBranches
              : [meta.defaultBranch ?? "main"]
        );
        const indexedBranches = deps.callGraphStore?.getRepoBranchSummaries(cfg.id) ?? [];
        const indexedBranchSet = new Set(indexedBranches.map((b) => b.branch));
        const trackedBranchCount = trackedSet.size;
        const trackedIndexedCount = [...trackedSet].filter((name) => indexedBranchSet.has(name)).length;
        const totalSymbols = indexedBranches.reduce((sum, b) => sum + (b.symbolCount || 0), 0);
        const totalCallEdges = indexedBranches.reduce((sum, b) => sum + (b.callEdgeCount || 0), 0);

        return {
          ...cfg,
          headSha: meta.headSha,
          synced: meta.exists,
          hasScipIndex: deps.scipStore?.hasIndex(cfg.id) ?? false,
          scipVariants: deps.scipStore?.listRepoVariants(cfg.id) ?? [],
          hasBuildDeps: deps.buildDepsStore?.hasDeps(cfg.id) ?? false,
          buildDepsVariants: deps.buildDepsStore?.listVariants(cfg.id) ?? [],
          branchCount: Math.max(gitBranches.length, indexedBranches.length),
          trackedBranchCount,
          trackedIndexedCount,
          totalSymbols,
          totalCallEdges,
          branches: gitBranches
            .map((b) => ({
              ...b,
              isTracked: trackedSet.has(b.name),
              scipIndexed: deps.scipStore?.hasIndex(cfg.id, b.name) ?? false,
              scipVariants: deps.scipStore?.listRepoVariants(cfg.id, b.name) ?? [],
            }))
            .filter((b) => b.isTracked || indexedBranchSet.has(b.name) || b.scipIndexed),
          indexedBranches,
          latestJob: (() => {
            const job = deps.refreshManager?.getLatestJob(cfg.id);
            if (!job) return undefined;
            return isAdmin ? job : { ...job, logs: [] };
          })(),
        };
      })
    );

    const totals = deps.callGraphStore?.getTotals() ?? {
      totalBranches: 0,
      totalSymbols: 0,
      totalCallEdges: 0,
    };
    const metricSnap = metrics.getSnapshot();
    const cacheStats = deps.contentCache?.getStats() ?? { entries: 0, bytes: 0, hits: 0, misses: 0 };
    const totalDiscoveredBranches = repos.reduce((sum, r) => sum + (r.branchCount || 0), 0);
    const totalTrackedBranches = repos.reduce((sum, r) => sum + (r.trackedBranchCount || 0), 0);
    const totalTrackedIndexedBranches = repos.reduce((sum, r) => sum + (r.trackedIndexedCount || 0), 0);
    const effectiveGitlabUrl = resolveEffectiveGitlabUrl(deps);

    res.json({
      auth: {
        role: session.role,
        username: session.username,
        authEnabled: deps.config.adminAuthEnabled,
        usingDefaultPassword: isAdmin ? deps.config.usingDefaultAdminPassword : false,
        authProviders: deps.config.authProviders,
        gitlabUrl: effectiveGitlabUrl,
      },
      summary: {
        totalRepos: repos.length,
        totalDiscoveredBranches,
        totalTrackedBranches,
        totalTrackedIndexedBranches,
        totalIndexedBranches: totals.totalBranches,
        totalSymbols: totals.totalSymbols,
        totalCallEdges: totals.totalCallEdges,
        activeJobs: deps.refreshManager?.getActiveJobCount() ?? 0,
        scipIndexedRepos: deps.scipStore?.countIndexedDistinctRepos() ?? 0,
      },
      analytics: {
        symbolKinds: deps.callGraphStore?.getSymbolKindStats() ?? [],
        toolCalls: metricSnap.toolCalls,
        authSummary: metricSnap.authSummary,
        authSingleflightCoalesced: deps.authService.getCoalescedCount(),
        lruCache: cacheStats,
      },
      schedule: deps.refreshManager?.getScheduleInfo() ?? { intervalMinutes: 0 },
      platforms: deps.platformsStore?.list() ?? [],
      repos,
      jobs: isAdmin ? (deps.refreshManager?.getRecentJobs(30) ?? []) : [],
      audit: isAdmin ? deps.audit.getRecent(100) : [],
    });
  });

  // Interactive Knowledge Graph / Call Graph / CMake Target Deps API
  app.get("/admin/api/graph", (req: Request, res: Response) => {
    if (!deps.callGraphStore && !deps.scipStore && !deps.buildDepsStore) {
      res.status(501).json({ error: "Call graph, SCIP, and build-deps stores are not enabled" });
      return;
    }

    const repoId = typeof req.query.repo === "string" ? req.query.repo.trim() : "";
    const repoCfg = repoId ? deps.registry.getConfig(repoId) : undefined;
    if (!repoId || !repoCfg) {
      res.status(400).json({ error: "Missing or unknown ?repo=<repo_id>" });
      return;
    }

    const indexed = deps.callGraphStore?.getRepoBranchSummaries(repoId) ?? [];
    const scipIndexedBranches = (deps.scipStore?.listIndexedRepos() ?? [])
      .filter((e) => e.repoId === repoId)
      .map((e) => e.branch);
    const depsIndexedBranches = deps.buildDepsStore?.listBranches(repoId) ?? [];
    const requestedBranch = typeof req.query.branch === "string" ? req.query.branch.trim() : "";
    const defaultBr = repoCfg.defaultBranch ?? "main";
    const branch =
      requestedBranch ||
      indexed.find((b) => b.branch === defaultBr)?.branch ||
      scipIndexedBranches.find((b) => b === defaultBr) ||
      depsIndexedBranches.find((b) => b === defaultBr) ||
      indexed[0]?.branch ||
      scipIndexedBranches[0] ||
      depsIndexedBranches[0] ||
      defaultBr;

    const mode: "call" | "file" | "deps" =
      req.query.mode === "file" ? "file" : req.query.mode === "deps" ? "deps" : "call";
    const rawSource = typeof req.query.source === "string" ? req.query.source.trim().toLowerCase() : "auto";
    const sourcePref: "auto" | "scip" | "l1" =
      rawSource === "scip" || rawSource === "l1" ? rawSource : "auto";
    const requestedVariant = typeof req.query.variant === "string" ? req.query.variant.trim() : undefined;
    const focusSymbol = typeof req.query.symbol === "string" ? req.query.symbol.trim() : undefined;
    const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 60;
    const maxNodes = Number.isFinite(rawLimit) ? rawLimit : 60;

    const availableVariants = deps.scipStore?.listRepoVariants(repoId, branch) ?? [];
    const hasScip = availableVariants.length > 0;
    const hasBuildDeps = deps.buildDepsStore?.hasDeps(repoId, branch) ?? false;

    if (mode === "deps") {
      const depGraph = deps.buildDepsStore?.getBranchGraph(repoId, branch, {
        focusSymbol,
        maxNodes,
        variant: requestedVariant,
      });
      if (!depGraph) {
        res.json({
          repo: repoId,
          branch,
          headSha: "",
          mode: "deps",
          source: "cmake",
          hasScip,
          hasBuildDeps: false,
          availableVariants: [],
          indexed: false,
          stats: { totalFiles: 0, totalSymbols: 0, totalEdges: 0, shownNodes: 0, shownEdges: 0 },
          nodes: [],
          edges: [],
          topHubs: [],
          symbols: [],
        });
        return;
      }
      res.json({ ...depGraph, indexed: true, hasScip, hasBuildDeps: true });
      return;
    }

    if (hasScip && sourcePref !== "l1" && deps.scipStore) {
      const scipGraph = deps.scipStore.getBranchGraph(repoId, branch, {
        focusSymbol,
        maxNodes,
        mode,
        variant: requestedVariant,
      });
      if (scipGraph && (sourcePref === "scip" || scipGraph.nodes.length > 0)) {
        res.json({ ...scipGraph, indexed: true, hasScip: true, hasBuildDeps });
        return;
      }
    }

    const l1Graph = deps.callGraphStore?.getBranchGraph(repoId, branch, {
      focusSymbol,
      maxNodes,
      mode,
    });
    if (!l1Graph) {
      res.json({
        repo: repoId,
        branch,
        headSha: "",
        mode,
        source: hasScip && sourcePref !== "l1" ? "scip" : "l1",
        hasScip,
        hasBuildDeps,
        availableVariants,
        indexed: false,
        stats: { totalFiles: 0, totalSymbols: 0, totalEdges: 0, shownNodes: 0, shownEdges: 0 },
        nodes: [],
        edges: [],
        topHubs: [],
        symbols: [],
      });
      return;
    }

    res.json({
      ...l1Graph,
      source: "l1",
      hasScip,
      hasBuildDeps,
      availableVariants,
      indexed: true,
    });
  });

  // Real-time SSE stream of refresh job progress (Admin sessions also receive live remote SCIP build logs)
  app.get("/admin/api/events", (req: Request, res: Response) => {
    const isAdmin = resolveWebSession(req, deps.config).role === "admin";
    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.flushHeaders();

    const send = (event: string, data: unknown) => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const onProgress = (job: RefreshJobProgress) =>
      send("progress", isAdmin ? job : { ...job, logs: [] });
    const onFinished = (job: RefreshJobProgress) =>
      send("job_finished", isAdmin ? job : { ...job, logs: [] });
    const onReposChanged = () => send("repos_changed", { ts: Date.now() });
    const onScipProgress = (job: RemoteScipJob) => send("scip_job_progress", job);
    const onScipFinished = (job: RemoteScipJob) => send("scip_job_finished", job);

    deps.refreshManager?.on("progress", onProgress);
    deps.refreshManager?.on("job_finished", onFinished);
    deps.refreshManager?.on("repos_changed", onReposChanged);
    if (isAdmin) {
      deps.remoteScipRunner?.on("scip_job_progress", onScipProgress);
      deps.remoteScipRunner?.on("scip_job_finished", onScipFinished);
    }

    const keepalive = setInterval(() => {
      res.write(": ping\n\n");
    }, 20_000);
    keepalive.unref();

    req.on("close", () => {
      clearInterval(keepalive);
      deps.refreshManager?.off("progress", onProgress);
      deps.refreshManager?.off("job_finished", onFinished);
      deps.refreshManager?.off("repos_changed", onReposChanged);
      if (isAdmin) {
        deps.remoteScipRunner?.off("scip_job_progress", onScipProgress);
        deps.remoteScipRunner?.off("scip_job_finished", onScipFinished);
      }
    });
  });
}
