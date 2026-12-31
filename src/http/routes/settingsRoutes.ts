import type { Express, Request, Response } from "express";
import { z } from "zod";
import { resolveEffectiveGitlabUrl, type RouteContext } from "./routeContext.js";

const PlatformUpsertSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().trim().min(1, "请填写平台名称").max(80),
  alias: z
    .string()
    .trim()
    .min(1, "请填写平台别名（alias）")
    .max(60)
    .regex(/^[A-Za-z0-9._-]+$/, "平台别名仅允许字母、数字、点、下划线和短横线"),
  moduleBuildCommand: z.string().trim().max(2000).optional(),
  fullBuildCommand: z.string().trim().max(2000).optional(),
});

const EmailConfigUpsertSchema = z.object({
  enabled: z.boolean().optional(),
  smtpHost: z.string().trim().max(200).optional(),
  smtpPort: z.coerce.number().int().min(1).max(65535).optional(),
  security: z.enum(["none", "starttls", "ssl"]).optional(),
  from: z.string().trim().max(300).optional(),
  to: z.string().trim().max(2000).optional(),
  subjectPrefix: z.string().trim().max(80).optional(),
  authEnabled: z.boolean().optional(),
  authUser: z.string().trim().max(200).optional(),
  authPass: z.string().max(500).optional(),
  notifyOnScipFail: z.boolean().optional(),
  notifyOnSyncFail: z.boolean().optional(),
});

const GitCredentialUpsertSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().trim().min(1, "请填写凭据名称").max(80),
  provider: z.enum(["gitlab"]).default("gitlab"),
  host: z.string().trim().max(200).optional(),
  username: z.string().trim().max(80).optional(),
  token: z.string().trim().max(500).optional(),
});

const SystemSettingsPatchSchema = z.object({
  l1SyncMode: z.enum(["manual", "daily", "interval"]).optional(),
  l1IntervalMinutes: z.coerce.number().int().min(1).max(1440).optional(),
  l1DailyTime: z
    .string()
    .trim()
    .refine((s) => /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s), "每日定时需为 24 小时制 HH:MM（如 02:30）")
    .optional(),
  gitFetchDepth: z.coerce.number().int().min(1).max(500).optional(),
  scipAutoRefreshLocalRepo: z.boolean().optional(),
});

/**
 * Registers system scheduling strategy, Git pull credential pool, platforms dictionary,
 * SMTP email notification config/test, and cache maintenance routes.
 */
export function registerSettingsRoutes(app: Express, ctx: RouteContext): void {
  const { deps, requireAdmin } = ctx;

  // Update scheduled refresh interval live without restarting
  app.put("/admin/api/scheduler", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.refreshManager) {
      res.status(501).json({ error: "Refresh manager not enabled" });
      return;
    }
    const minutes = Number((req.body as { intervalMinutes?: number })?.intervalMinutes ?? 0);
    if (!Number.isFinite(minutes) || minutes < 0) {
      res.status(400).json({ error: "intervalMinutes must be a non-negative number" });
      return;
    }
    deps.refreshManager.setScheduleMinutes(minutes);
    if (deps.systemSettingsStore) {
      deps.systemSettingsStore.update({
        l1SyncMode: minutes > 0 ? "interval" : "manual",
        l1IntervalMinutes: minutes > 0 ? minutes : deps.systemSettingsStore.get().l1IntervalMinutes,
      });
    }
    res.json({ ok: true, schedule: deps.refreshManager.getScheduleInfo() });
  });

  // --- Admin-Only System Scheduling, Build Pipeline Strategy & Cache Maintenance ---
  app.get("/admin/api/system-settings", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const schedule = deps.refreshManager?.getScheduleInfo() ?? {
      mode: deps.config.refreshIntervalMinutes > 0 ? "interval" : "manual",
      intervalMinutes: deps.config.refreshIntervalMinutes,
      dailyTime: "02:30",
      gitFetchDepth: deps.config.gitFetchDepth,
    };
    const settings = deps.systemSettingsStore?.get() ?? {
      l1SyncMode: schedule.mode,
      l1IntervalMinutes: schedule.intervalMinutes || 30,
      l1DailyTime: schedule.dailyTime || "02:30",
      gitFetchDepth: schedule.gitFetchDepth || deps.config.gitFetchDepth,
      scipAutoRefreshLocalRepo: true,
      updatedAt: new Date().toISOString(),
    };

    res.json({
      settings,
      schedule,
      runtime: {
        gitlabUrl: resolveEffectiveGitlabUrl(deps),
        authProviders: deps.config.authProviders,
        permissionCacheTtlMs: deps.config.permissionCacheTtlMs,
        rateLimitRpm: deps.config.rateLimitRpm,
        authSingleflightCoalesced: deps.authService.getCoalescedCount(),
        lruCache: deps.contentCache?.getStats() ?? { entries: 0, bytes: 0, hits: 0, misses: 0 },
      },
      nodes: deps.remoteNodesStore?.listNodesPublic() ?? [],
      bindings: deps.remoteNodesStore?.listBindings() ?? [],
      fullBuilds: deps.remoteNodesStore?.listFullBuilds() ?? [],
      recentScipJobs: deps.remoteScipRunner?.getJobs(30) ?? [],
      gitCredentials: deps.gitCredentialsStore?.listPublic() ?? [],
    });
  });

  app.put("/admin/api/system-settings", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const parsed = SystemSettingsPatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    try {
      const updated = deps.systemSettingsStore
        ? deps.systemSettingsStore.update(parsed.data)
        : {
            l1SyncMode: parsed.data.l1SyncMode ?? "manual",
            l1IntervalMinutes: parsed.data.l1IntervalMinutes ?? 30,
            l1DailyTime: parsed.data.l1DailyTime ?? "02:30",
            gitFetchDepth: parsed.data.gitFetchDepth ?? deps.config.gitFetchDepth,
            scipAutoRefreshLocalRepo: parsed.data.scipAutoRefreshLocalRepo ?? true,
            updatedAt: new Date().toISOString(),
          };
      deps.refreshManager?.applySchedule(updated);
      res.json({
        ok: true,
        settings: updated,
        schedule: deps.refreshManager?.getScheduleInfo() ?? {
          mode: updated.l1SyncMode,
          intervalMinutes: updated.l1IntervalMinutes,
          dailyTime: updated.l1DailyTime,
          gitFetchDepth: updated.gitFetchDepth,
        },
      });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Admin-Only Multi-PAT Git Credential Pool (auto-matched read-only pull credentials) ---
  app.get("/admin/api/git-credentials", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    res.json({ credentials: deps.gitCredentialsStore?.listPublic() ?? [] });
  });

  app.post("/admin/api/git-credentials", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.gitCredentialsStore) {
      res.status(501).json({ error: "Git 凭据池未启用" });
      return;
    }
    const parsed = GitCredentialUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    try {
      const saved = deps.gitCredentialsStore.upsert(parsed.data);
      res.json({ ok: true, credential: saved });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "保存凭据失败" });
    }
  });

  app.delete("/admin/api/git-credentials", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.gitCredentialsStore) {
      res.status(501).json({ error: "Git 凭据池未启用" });
      return;
    }
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!id || !deps.gitCredentialsStore.delete(id)) {
      res.status(404).json({ error: "凭据不存在" });
      return;
    }
    res.json({ ok: true, deleted: id });
  });

  app.post("/admin/api/git-credentials/verify", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.gitCredentialsStore) {
      res.status(501).json({ error: "Git 凭据池未启用" });
      return;
    }
    const id =
      typeof (req.body as { id?: unknown })?.id === "string"
        ? (req.body as { id: string }).id.trim()
        : "";
    if (!id) {
      res.status(400).json({ error: "缺少凭据 ID" });
      return;
    }
    const result = await deps.gitCredentialsStore.verifyCredential(id, {
      gitlabUrl: resolveEffectiveGitlabUrl(deps),
    });
    res.json(result);
  });

  // --- Platform / Chip Dictionary (public read, admin write) ---
  app.get("/api/platforms", (_req: Request, res: Response) => {
    res.json({ platforms: deps.platformsStore?.list() ?? [] });
  });

  app.post("/admin/api/platforms", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.platformsStore) {
      res.status(501).json({ error: "平台管理未启用" });
      return;
    }
    const parsed = PlatformUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    try {
      const saved = deps.platformsStore.upsert(parsed.data);
      res.json({ ok: true, platform: saved });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "保存平台失败" });
    }
  });

  app.delete("/admin/api/platforms", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.platformsStore) {
      res.status(501).json({ error: "平台管理未启用" });
      return;
    }
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!id || !deps.platformsStore.delete(id)) {
      res.status(404).json({ error: "平台不存在" });
      return;
    }
    res.json({ ok: true, deleted: id });
  });

  // --- Admin-Only SMTP Email Notification Settings & Test Delivery ---
  app.get("/admin/api/email-config", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.emailSettingsStore) {
      res.status(501).json({ error: "邮件通知服务未启用" });
      return;
    }
    res.json({
      config: deps.emailSettingsStore.getPublic(),
      lastDelivery: deps.emailService?.getLastDelivery() ?? null,
    });
  });

  app.post("/admin/api/email-config", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.emailSettingsStore) {
      res.status(501).json({ error: "邮件通知服务未启用" });
      return;
    }
    const parsed = EmailConfigUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    try {
      const updated = deps.emailSettingsStore.update(parsed.data);
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "保存邮件配置失败" });
    }
  });

  app.post("/admin/api/email/test", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.emailService) {
      res.status(501).json({ error: "邮件通知服务未启用" });
      return;
    }
    const result = await deps.emailService.sendTestEmail();
    if (!result.ok) {
      res.status(400).json({
        ok: false,
        error: result.error || "测试邮件发送失败",
        lastDelivery: deps.emailService.getLastDelivery() ?? null,
      });
      return;
    }
    res.json({
      ok: true,
      recipients: result.recipients ?? [],
      lastDelivery: deps.emailService.getLastDelivery() ?? null,
    });
  });

  app.post("/admin/api/cache/clear", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    const rawTarget = (req.body as { target?: string })?.target ?? "all";
    const target = rawTarget === "auth" || rawTarget === "content" ? rawTarget : "all";
    if (target === "auth" || target === "all") {
      deps.authService.invalidateCache();
    }
    if (target === "content" || target === "all") {
      deps.contentCache?.clear();
      deps.registry.invalidateCache();
    }
    res.json({
      ok: true,
      cleared: target,
      lruCache: deps.contentCache?.getStats() ?? { entries: 0, bytes: 0, hits: 0, misses: 0 },
    });
  });
}
