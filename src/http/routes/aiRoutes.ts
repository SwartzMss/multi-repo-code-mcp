import type { Express, Request, Response } from "express";
import { z } from "zod";
import type { RouteContext } from "./routeContext.js";

const AiConfigUpsertSchema = z.object({
  enabled: z.boolean().optional(),
  baseUrl: z.string().trim().max(400).optional(),
  model: z.string().trim().max(120).optional(),
  apiKey: z.string().max(500).optional(),
  clearApiKey: z.boolean().optional(),
  timeoutMs: z.coerce.number().int().min(5_000).max(180_000).optional(),
  maxSteps: z.coerce.number().int().min(1).max(12).optional(),
});

const AiDiscoverSchema = z.object({
  mode: z.enum(["module", "full"]),
  nodeId: z.string().trim().min(1, "请先选择远端编译机"),
  repoId: z.string().trim().max(200).optional(),
  groupName: z.string().trim().max(120).optional(),
  hintDir: z.string().trim().max(500).optional(),
  variant: z.string().trim().max(60).optional(),
});

/**
 * Registers Admin-only AI Assistant routes:
 * - GET/POST /admin/api/ai-config
 * - POST /admin/api/ai/test
 * - POST /admin/api/ai/discover (read-only remote directory/build discovery agent)
 * - POST /admin/api/ai/diagnose-job (failure root-cause analyzer)
 */
export function registerAiRoutes(app: Express, ctx: RouteContext): void {
  const { deps, requireAdmin } = ctx;

  app.get("/admin/api/ai-config", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.aiSettingsStore) {
      res.status(501).json({ error: "AI 助手服务未启用" });
      return;
    }
    res.json({ config: deps.aiSettingsStore.getPublic() });
  });

  app.post("/admin/api/ai-config", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.aiSettingsStore) {
      res.status(501).json({ error: "AI 助手服务未启用" });
      return;
    }
    const parsed = AiConfigUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    try {
      const updated = deps.aiSettingsStore.update(parsed.data);
      res.json({ ok: true, config: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : "保存 AI 配置失败" });
    }
  });

  app.post("/admin/api/ai/test", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.aiAgentService) {
      res.status(501).json({ error: "AI 助手服务未启用" });
      return;
    }
    const result = await deps.aiAgentService.testConnection();
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  });

  app.post("/admin/api/ai/discover", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.aiAgentService) {
      res.status(501).json({ error: "AI 助手服务未启用" });
      return;
    }
    const parsed = AiDiscoverSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    const result = await deps.aiAgentService.discoverBuildConfig(parsed.data);
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  });

  app.post("/admin/api/ai/diagnose-job", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.aiAgentService || !deps.remoteScipRunner) {
      res.status(501).json({ error: "AI 助手或远程任务服务未启用" });
      return;
    }
    const jobId =
      typeof (req.body as { jobId?: unknown })?.jobId === "string"
        ? (req.body as { jobId: string }).jobId.trim()
        : "";
    if (!jobId) {
      res.status(400).json({ error: "缺少 jobId" });
      return;
    }
    const job = deps.remoteScipRunner.getJob(jobId);
    if (!job) {
      res.status(404).json({ error: "未找到对应的远程 SCIP 任务记录" });
      return;
    }
    const result = await deps.aiAgentService.diagnoseScipJob(job);
    if (!result.ok) {
      res.status(400).json(result);
      return;
    }
    res.json(result);
  });
}
