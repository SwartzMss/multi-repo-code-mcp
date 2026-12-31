import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import {
  assertSafeRepoId,
  loadRepoConfigs,
  writeReposConfigAtomic,
  type AppConfig,
} from "../../config.js";
import { detectRemoteBranches } from "../../sync/gitSync.js";
import type { RepoConfig } from "../../types.js";
import {
  inferRepoId,
  inferRepoProvider,
  normalizeRemoteUrl,
  type RouteContext,
} from "./routeContext.js";

const RepoUpsertSchema = z.object({
  id: z
    .string()
    .optional()
    .transform((s) => (s ? s.trim().replace(/^\/+|\/+$/g, "") : undefined))
    .refine((s) => {
      if (!s) return true;
      try {
        assertSafeRepoId(s);
        return true;
      } catch {
        return false;
      }
    }, "Invalid repository ID (only alphanumeric, '.', '_', '-', '/' allowed; no '..')"),
  provider: z.enum(["gitlab", "local"]).optional(),
  providerPath: z.string().optional(),
  remoteUrl: z.string().optional(),
  localPath: z.string().optional(),
  defaultBranch: z.string().optional(),
  trackedBranches: z.array(z.string()).optional(),
  languages: z.array(z.string()).optional(),
  visibility: z.enum(["private", "internal", "public"]).default("private"),
  description: z.string().optional(),
  wikiUrl: z
    .string()
    .optional()
    .refine(
      (u) => !u || /^https?:\/\/.+/i.test(u.trim()),
      "wikiUrl must start with http:// or https://"
    ),
  enabled: z.boolean().default(true),
  refreshNow: z.boolean().optional(),
});

function normalizeRepoInput(
  parsed: z.infer<typeof RepoUpsertSchema>,
  config?: Pick<AppConfig, "gitlabUrl" | "authProviders">
): RepoConfig {
  const defaultBranch = parsed.defaultBranch?.trim() || undefined;
  const cleanedTracked = (parsed.trackedBranches ?? []).map((s) => s.trim()).filter(Boolean);
  const tracked =
    cleanedTracked.length > 0
      ? [...new Set(cleanedTracked)]
      : defaultBranch
        ? [defaultBranch]
        : [];
  const remoteUrl = normalizeRemoteUrl(parsed.remoteUrl);
  const localPath = parsed.localPath?.trim() || undefined;
  const resolvedId = parsed.id || inferRepoId(remoteUrl, localPath);
  if (!resolvedId) {
    throw new Error("无法自动识别仓库标识，请填写有效的 Git Remote URL 或本地路径");
  }
  const safeId = assertSafeRepoId(resolvedId);
  const provider = parsed.provider ?? inferRepoProvider(remoteUrl, config);

  return {
    id: safeId,
    provider,
    providerPath: (parsed.providerPath ?? safeId).replace(/^\/+|\/+$/g, ""),
    remoteUrl,
    localPath,
    defaultBranch,
    trackedBranches: tracked,
    languages: parsed.languages ?? [],
    visibility: parsed.visibility,
    description: parsed.description ?? "",
    wikiUrl: parsed.wikiUrl || undefined,
    enabled: parsed.enabled,
  };
}

/**
 * Registers the raw binary SCIP upload endpoint (must be mounted BEFORE `express.json()`).
 */
export function registerScipUploadRoute(app: Express, ctx: RouteContext): void {
  const { deps, requireAdmin } = ctx;
  app.post(
    "/admin/scip/upload",
    express.raw({ type: "application/octet-stream", limit: "100mb" }),
    (req: Request, res: Response) => {
      if (!requireAdmin(req, res)) return;
      if (!deps.scipStore) {
        res.status(501).json({ error: "SCIP index store not enabled" });
        return;
      }

      const repoId = typeof req.query.repo === "string" ? req.query.repo.trim() : "";
      const commitSha = typeof req.query.sha === "string" ? req.query.sha.trim() : "unknown";
      const repoCfg = repoId ? deps.registry.getConfig(repoId) : undefined;
      if (!repoId || !repoCfg) {
        res.status(400).json({ error: "Missing or unknown ?repo=<repo_id>" });
        return;
      }
      const branch =
        (typeof req.query.branch === "string" && req.query.branch.trim()) ||
        repoCfg.defaultBranch ||
        "main";
      const variant =
        (typeof req.query.variant === "string" && req.query.variant.trim()) ||
        (typeof req.query.platform === "string" && req.query.platform.trim()) ||
        "default";
      if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
        res.status(400).json({ error: "Empty application/octet-stream SCIP payload" });
        return;
      }

      try {
        const result = deps.scipStore.importScipBuffer(repoId, req.body, commitSha, branch, variant);
        deps.refreshManager?.notifyReposChanged();
        res.json({ ok: true, ...result });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Failed to decode SCIP payload",
        });
      }
    }
  );

  // Raw text/binary upload endpoint for CMake `--graphviz=deps.dot` dependency graphs
  app.post(
    "/admin/build-deps/upload",
    express.text({
      type: ["text/plain", "text/vnd.graphviz", "application/octet-stream", "*/*"],
      limit: "20mb",
    }),
    (req: Request, res: Response) => {
      if (!requireAdmin(req, res)) return;
      if (!deps.buildDepsStore) {
        res.status(501).json({ error: "Build dependency store not enabled" });
        return;
      }
      const repoId = typeof req.query.repo === "string" ? req.query.repo.trim() : "";
      const commitSha = typeof req.query.sha === "string" ? req.query.sha.trim() : "unknown";
      const repoCfg = repoId ? deps.registry.getConfig(repoId) : undefined;
      if (!repoId || !repoCfg) {
        res.status(400).json({ error: "Missing or unknown ?repo=<repo_id>" });
        return;
      }
      const branch =
        (typeof req.query.branch === "string" && req.query.branch.trim()) ||
        repoCfg.defaultBranch ||
        "main";
      const variant =
        (typeof req.query.variant === "string" && req.query.variant.trim()) ||
        (typeof req.query.platform === "string" && req.query.platform.trim()) ||
        "default";
      const dotText = typeof req.body === "string" ? req.body : "";
      if (!dotText.trim()) {
        res.status(400).json({ error: "Empty CMake deps.dot payload" });
        return;
      }
      try {
        const result = deps.buildDepsStore.importDotText(
          repoId,
          dotText,
          commitSha,
          branch,
          variant,
          "upload:deps.dot"
        );
        deps.refreshManager?.notifyReposChanged();
        res.json({ ok: true, ...result });
      } catch (err) {
        res.status(400).json({
          error: err instanceof Error ? err.message : "Failed to parse CMake deps.dot payload",
        });
      }
    }
  );
}

/**
 * Registers repository onboarding/CRUD, branch auto-detection, manual refresh, and config reload routes.
 */
export function registerRepoRoutes(app: Express, ctx: RouteContext): void {
  const { deps, requireAdmin } = ctx;

  // Auto-detect remote defaultBranch and branch list via `git ls-remote --symref --heads` (zero clone)
  app.post("/admin/api/detect-branches", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const body = req.body as { remoteUrl?: string; repoId?: string };
    const normalizedUrl = normalizeRemoteUrl(body?.remoteUrl);
    const repoId = typeof body?.repoId === "string" ? body.repoId.trim() : "";

    if (normalizedUrl) {
      const provider = inferRepoProvider(normalizedUrl, deps.config);
      let inferredId: string | undefined;
      try {
        inferredId = inferRepoId(normalizedUrl);
      } catch {
        inferredId = undefined;
      }

      try {
        const detected = await detectRemoteBranches(
          normalizedUrl,
          provider,
          deps.config,
          12_000,
          deps.gitCredentialsStore,
          repoId || inferredId
        );
        res.json({
          ok: true,
          source: "remote",
          repoId: inferredId,
          provider,
          defaultBranch: detected.defaultBranch,
          branches: detected.branches,
          matchedCredentialName: detected.matchedCredentialName,
        });
        return;
      } catch (err) {
        if (repoId && deps.registry.getConfig(repoId)) {
          const localBranches = await deps.registry.getBranchesAsync(repoId);
          if (localBranches.length > 0) {
            const def =
              localBranches.find((b) => b.isDefault)?.name ??
              deps.registry.getConfig(repoId)?.defaultBranch ??
              localBranches[0].name;
            res.json({
              ok: true,
              source: "local_cache",
              repoId,
              provider,
              defaultBranch: def,
              branches: localBranches.map((b) => b.name),
            });
            return;
          }
        }
        res.status(400).json({
          error: err instanceof Error ? err.message : "检测远端分支失败",
        });
        return;
      }
    }

    if (repoId && deps.registry.getConfig(repoId)) {
      const cfg = deps.registry.getConfig(repoId)!;
      const localBranches = await deps.registry.getBranchesAsync(repoId);
      const def =
        localBranches.find((b) => b.isDefault)?.name ??
        cfg.defaultBranch ??
        localBranches[0]?.name ??
        "main";
      res.json({
        ok: true,
        source: "local",
        repoId,
        provider: cfg.provider,
        defaultBranch: def,
        branches: localBranches.length > 0 ? localBranches.map((b) => b.name) : [def],
      });
      return;
    }

    res.status(400).json({ error: "请先填写 Git Remote URL 再检测分支" });
  });

  // Manual repo onboarding (POST) — auto-detects real remote defaultBranch if omitted, persists & hot-reloads
  app.post("/admin/api/repos", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const parsed = RepoUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }

    let repoCfg: RepoConfig;
    try {
      repoCfg = normalizeRepoInput(parsed.data, deps.config);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid repository payload" });
      return;
    }
    if (deps.registry.getConfig(repoCfg.id)) {
      res.status(409).json({ error: `Repository already exists: ${repoCfg.id}` });
      return;
    }

    if (!repoCfg.defaultBranch && repoCfg.provider !== "local" && repoCfg.remoteUrl) {
      try {
        const detected = await detectRemoteBranches(
          repoCfg.remoteUrl,
          repoCfg.provider,
          deps.config,
          3_000,
          deps.gitCredentialsStore,
          repoCfg.id
        );
        if (detected.defaultBranch) {
          repoCfg = {
            ...repoCfg,
            defaultBranch: detected.defaultBranch,
            trackedBranches:
              repoCfg.trackedBranches && repoCfg.trackedBranches.length > 0
                ? repoCfg.trackedBranches
                : [detected.defaultBranch],
          };
        }
      } catch {
        // Offline or auth pending — RefreshManager will auto-detect upon first clone
      }
    }

    const updated = [...deps.registry.getAllConfigs(), repoCfg].sort((a, b) =>
      a.id.localeCompare(b.id)
    );
    writeReposConfigAtomic(deps.config.reposConfigPath, updated);
    deps.registry.reload(updated);
    deps.authService.invalidateCache();
    deps.refreshManager?.notifyReposChanged();

    if (parsed.data.refreshNow && deps.refreshManager) {
      void deps.refreshManager.refreshRepo(repoCfg.id, { trigger: "onboard", force: false });
    }

    res.status(201).json({ ok: true, repo: repoCfg, totalRepos: updated.length });
  });

  // Edit existing repo & tracked branches (PUT) — hot-applied immediately
  app.put("/admin/api/repos", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const parsed = RepoUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }

    let repoCfg: RepoConfig;
    try {
      repoCfg = normalizeRepoInput(parsed.data, deps.config);
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "Invalid repository payload" });
      return;
    }
    if (!deps.registry.getConfig(repoCfg.id)) {
      res.status(404).json({ error: `Repository not found: ${repoCfg.id}` });
      return;
    }

    const updated = deps.registry
      .getAllConfigs()
      .map((r) => (r.id === repoCfg.id ? repoCfg : r))
      .sort((a, b) => a.id.localeCompare(b.id));
    writeReposConfigAtomic(deps.config.reposConfigPath, updated);
    deps.registry.reload(updated);
    deps.authService.invalidateCache();
    deps.refreshManager?.notifyReposChanged();

    res.json({ ok: true, repo: repoCfg });
  });

  // Remove a repo (DELETE ?id=...) — hot-applied immediately
  app.delete("/admin/api/repos", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const repoId = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!repoId || !deps.registry.getConfig(repoId)) {
      res.status(404).json({ error: "Repository not found" });
      return;
    }

    const updated = deps.registry.getAllConfigs().filter((r) => r.id !== repoId);
    writeReposConfigAtomic(deps.config.reposConfigPath, updated);
    deps.registry.reload(updated);
    deps.callGraphStore?.removeRepo(repoId);
    deps.scipStore?.removeRepo(repoId);
    deps.buildDepsStore?.removeRepo(repoId);
    deps.remoteNodesStore?.removeRepoBindings(repoId);
    deps.refreshManager?.removeRepo(repoId);
    deps.contentCache?.deleteByPrefix(`file:${repoId}:`);
    deps.contentCache?.deleteByPrefix(`tree:${repoId}:`);
    deps.contentCache?.deleteByPrefix(`sym:${repoId}:`);
    deps.authService.invalidateCache();
    deps.gitCredentialsStore?.removeRepoBinding(repoId);
    deps.refreshManager?.notifyReposChanged();

    res.json({ ok: true, removed: repoId, totalRepos: updated.length });
  });

  // Trigger manual refresh for one repo or all repos (pass ?wait=true to await completion)
  app.post("/admin/api/refresh", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.refreshManager) {
      res.status(501).json({ error: "Refresh manager not enabled" });
      return;
    }

    const body = req.body as { repoId?: string; all?: boolean; force?: boolean };
    const wait = req.query.wait === "true";

    if (body?.all) {
      const promise = deps.refreshManager.refreshAll({
        trigger: "manual",
        force: Boolean(body.force),
      });
      if (wait) {
        const jobs = await promise;
        res.json({ ok: true, jobs });
      } else {
        void promise;
        res.status(202).json({ ok: true, started: "all" });
      }
      return;
    }

    if (!body?.repoId || !deps.registry.getConfig(body.repoId)) {
      res.status(400).json({ error: "Missing or unknown repoId" });
      return;
    }

    const promise = deps.refreshManager.refreshRepo(body.repoId, {
      trigger: "manual",
      force: Boolean(body.force),
    });
    if (wait) {
      const job = await promise;
      res.json({ ok: true, job });
    } else {
      void promise;
      res.status(202).json({ ok: true, started: body.repoId });
    }
  });

  // Hot-reload repos.json from disk without restarting
  app.post("/admin/reload", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const fresh = loadRepoConfigs(deps.config.reposConfigPath);
    deps.registry.reload(fresh);
    deps.authService.invalidateCache();
    deps.contentCache?.clear();
    deps.refreshManager?.notifyReposChanged();
    res.json({ ok: true, configuredRepos: fresh.length, cacheInvalidated: true });
  });
}
