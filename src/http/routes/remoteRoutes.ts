import type { Express, Request, Response } from "express";
import { z } from "zod";
import type { RouteContext } from "./routeContext.js";

const RemoteNodeUpsertSchema = z.object({
  id: z.string().max(80).optional(),
  name: z.string().trim().min(1, "请填写编译机名称").max(80),
  platform: z.string().trim().min(1).max(32).default("qnx"),
  host: z.string().trim().min(1, "请填写远端主机 IP 或域名").max(200),
  port: z.coerce.number().int().min(1).max(65535).optional().default(22),
  username: z.string().trim().min(1, "请填写 SSH 登录用户名").max(80),
  authType: z.enum(["key", "password"]).default("key"),
  privateKeyPath: z.string().max(400).optional(),
  secret: z.string().max(16_000).optional(),
  passphrase: z.string().max(500).optional(),
  scipClangPath: z.string().trim().max(400).optional().default(""),
  nodePath: z.string().max(200).optional(),
  workDir: z.string().trim().max(400).optional().default("~/code-mcp-workspace"),
  defaultSysroot: z.string().max(400).optional(),
  defaultTarget: z.string().max(120).optional(),
  envSetupCmd: z.string().max(1000).optional(),
  description: z.string().max(400).optional(),
});

const FullBuildModuleSchema = z.object({
  repoId: z.string().trim().min(1, "请选择仓库"),
  branch: z.string().trim().min(1, "请填写分支").max(120),
  modulePath: z.string().trim().max(500).optional().default(""),
  compdbPath: z.string().trim().max(500).optional().default(""),
  extraArgs: z.array(z.string().max(200)).max(30).optional(),
});

const FullBuildGroupUpsertSchema = z.object({
  id: z.string().max(120).optional(),
  name: z.string().trim().min(1, "请填写全量构建组名称").max(100),
  nodeId: z.string().trim().min(1, "请选择远端编译机"),
  variant: z.string().trim().min(1, "请填写平台变体（如 qnx / android / tbox）").max(40),
  workspaceRoot: z.string().trim().max(500).optional().default(""),
  syncCommand: z.string().max(1000).optional(),
  buildCommand: z.string().trim().max(2000).optional().default(""),
  sharedCompdbPath: z.string().max(500).optional(),
  targetTriple: z.string().max(120).optional(),
  sysroot: z.string().max(500).optional(),
  extraArgs: z.array(z.string().max(200)).max(30).optional(),
  jobs: z.coerce.number().int().min(1).max(128).optional(),
  scheduleTime: z
    .string()
    .trim()
    .refine(
      (s) => s === "" || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s),
      "定时触发时间需为 24 小时制 HH:MM（如 02:00）"
    )
    .optional(),
  modules: z.array(FullBuildModuleSchema).min(1, "请至少勾选 1 个模块仓库").max(100),
});

const ScipBindingUpsertSchema = z.object({
  id: z.string().max(120).optional(),
  repoId: z.string().trim().min(1, "请选择仓库"),
  nodeId: z.string().trim().min(1, "请选择远端编译机"),
  branch: z.string().trim().min(1, "请填写目标分支").max(120),
  variant: z.string().trim().min(1, "请填写平台变体（如 qnx / android / tbox）").max(40),
  remoteProjectRoot: z.string().trim().max(500).optional().default(""),
  remoteCompdbPath: z.string().trim().max(500).optional().default(""),
  targetTriple: z.string().max(120).optional(),
  sysroot: z.string().max(500).optional(),
  extraArgs: z.array(z.string().max(200)).max(30).optional(),
  jobs: z.coerce.number().int().min(1).max(128).optional(),
  sample: z.coerce.number().int().min(1).max(5000).optional(),
  scheduleTime: z
    .string()
    .trim()
    .refine(
      (s) => s === "" || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s),
      "定时触发时间需为 24 小时制 HH:MM（如 03:00）"
    )
    .optional(),
  autoGitPull: z.boolean().optional(),
  remoteBuildCommand: z.string().trim().max(1000).optional().default(""),
});

const BindingSchedulePatchSchema = z.object({
  bindingId: z.string().trim().min(1, "缺少 bindingId"),
  scheduleTime: z
    .string()
    .trim()
    .refine(
      (s) => s === "" || /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(s),
      "定时触发时间需为 24 小时制 HH:MM（如 03:00）"
    )
    .optional(),
  autoGitPull: z.boolean().optional(),
  remoteBuildCommand: z.string().max(1000).optional(),
});

/**
 * Registers Admin-only Remote Linux Build Nodes, SFTP scip-clang deployment,
 * single-module SCIP bindings, full-source build groups, and job triggers.
 */
export function registerRemoteRoutes(app: Express, ctx: RouteContext): void {
  const { deps, requireAdmin } = ctx;

  app.get("/admin/api/remote-nodes", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    res.json({
      enabled: Boolean(deps.remoteNodesStore && deps.remoteScipRunner),
      nodes: deps.remoteNodesStore?.listNodesPublic() ?? [],
      bindings: deps.remoteNodesStore?.listBindings() ?? [],
      fullBuilds: deps.remoteNodesStore?.listFullBuilds() ?? [],
      jobs: deps.remoteScipRunner?.getJobs(30) ?? [],
    });
  });

  app.post("/admin/api/remote-nodes", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const parsed = RemoteNodeUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    const saved = deps.remoteNodesStore.upsertNode(parsed.data);
    res.json({ ok: true, node: saved });
  });

  app.delete("/admin/api/remote-nodes", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!id || !deps.remoteNodesStore.deleteNode(id)) {
      res.status(404).json({ error: "远端编译机不存在" });
      return;
    }
    res.json({ ok: true, removed: id });
  });

  app.post("/admin/api/remote-nodes/test", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteScipRunner) {
      res.status(501).json({ error: "Remote SCIP runner not enabled" });
      return;
    }
    const id = typeof (req.body as { id?: string })?.id === "string" ? (req.body as { id: string }).id.trim() : "";
    if (!id) {
      res.status(400).json({ error: "缺少编译机 id" });
      return;
    }
    try {
      const probe = await deps.remoteScipRunner.testNodeConnection(id);
      res.json(probe);
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/admin/api/remote-nodes/local-binaries", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteScipRunner) {
      res.status(501).json({ error: "Remote SCIP runner not enabled" });
      return;
    }
    res.json({
      binaries: deps.remoteScipRunner.listLocalScipBinaries(),
    });
  });

  app.post("/admin/api/remote-nodes/deploy-scip-clang", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteScipRunner) {
      res.status(501).json({ error: "Remote SCIP runner not enabled" });
      return;
    }
    const body = req.body as { nodeId?: string; binaryName?: string; targetPath?: string };
    const nodeId = typeof body?.nodeId === "string" ? body.nodeId.trim() : "";
    const binaryName = typeof body?.binaryName === "string" ? body.binaryName.trim() : "";
    const targetPath = typeof body?.targetPath === "string" ? body.targetPath.trim() : undefined;
    if (!nodeId || !binaryName) {
      res.status(400).json({ ok: false, error: "缺少 nodeId 或 binaryName" });
      return;
    }
    try {
      const result = await deps.remoteScipRunner.deployScipClangBinary(nodeId, binaryName, targetPath);
      if (!result.ok) {
        res.status(400).json(result);
        return;
      }
      res.json(result);
    } catch (err) {
      res.status(400).json({ ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/admin/api/scip-bindings", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const parsed = ScipBindingUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    if (!deps.registry.getConfig(parsed.data.repoId)) {
      res.status(400).json({ error: `仓库不存在: ${parsed.data.repoId}` });
      return;
    }
    const platModCmd = deps.platformsStore?.getByAlias(parsed.data.variant)?.moduleBuildCommand;
    if (!parsed.data.remoteBuildCommand && !platModCmd) {
      res.status(400).json({
        error: "请填写模块构建命令，或在「平台管理」中为该平台配置默认模块构建命令",
      });
      return;
    }
    try {
      const binding = deps.remoteNodesStore.upsertBinding(parsed.data);
      res.json({ ok: true, binding });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete("/admin/api/scip-bindings", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!id || !deps.remoteNodesStore.deleteBinding(id)) {
      res.status(404).json({ error: "SCIP 远程任务绑定不存在" });
      return;
    }
    res.json({ ok: true, removed: id });
  });

  app.patch("/admin/api/scip-bindings/schedule", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const parsed = BindingSchedulePatchSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    try {
      const updated = deps.remoteNodesStore.updateBindingSchedule(parsed.data.bindingId, {
        scheduleTime: parsed.data.scheduleTime,
        autoGitPull: parsed.data.autoGitPull,
        remoteBuildCommand: parsed.data.remoteBuildCommand,
      });
      if (!updated) {
        res.status(404).json({ error: "SCIP 远程任务绑定不存在" });
        return;
      }
      res.json({ ok: true, binding: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.get("/admin/api/scip-jobs", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    res.json({ jobs: deps.remoteScipRunner?.getJobs(30) ?? [] });
  });

  app.post("/admin/api/scip-jobs/cancel", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteScipRunner) {
      res.status(501).json({ error: "Remote SCIP runner not enabled" });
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
    if (!deps.remoteScipRunner.cancelJob(jobId)) {
      res.status(404).json({ error: "任务已结束或不存在" });
      return;
    }
    res.json({ ok: true, cancelled: jobId });
  });

  app.post("/admin/api/scip-jobs/run", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteScipRunner) {
      res.status(501).json({ error: "Remote SCIP runner not enabled" });
      return;
    }
    const body = req.body as { bindingId?: string; sample?: number; skipBuild?: boolean };
    const bindingId = typeof body?.bindingId === "string" ? body.bindingId.trim() : "";
    if (!bindingId) {
      res.status(400).json({ error: "缺少 bindingId" });
      return;
    }
    const sample =
      typeof body?.sample === "number" && Number.isFinite(body.sample) && body.sample > 0
        ? Math.floor(body.sample)
        : undefined;
    const skipBuild = Boolean(body?.skipBuild);
    const wait = req.query.wait === "true";

    try {
      const promise = deps.remoteScipRunner.triggerBindingJob(bindingId, { sample, skipBuild });
      if (wait) {
        const job = await promise;
        res.json({ ok: job.state === "completed", job });
      } else {
        void promise;
        res.status(202).json({ ok: true, started: bindingId });
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  // --- Full-Source Build Groups (1 full build -> N checked module repos) ---
  app.post("/admin/api/full-builds", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const parsed = FullBuildGroupUpsertSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues.map((i) => i.message).join("; ") });
      return;
    }
    for (const m of parsed.data.modules) {
      if (!deps.registry.getConfig(m.repoId)) {
        res.status(400).json({ error: `仓库不存在: ${m.repoId}` });
        return;
      }
    }
    const platFullCmd = deps.platformsStore?.getByAlias(parsed.data.variant)?.fullBuildCommand;
    if (!parsed.data.buildCommand && !platFullCmd) {
      res.status(400).json({
        error: "请填写全量构建命令，或在「平台管理」中为该平台配置默认全量构建命令",
      });
      return;
    }
    try {
      const group = deps.remoteNodesStore.upsertFullBuild(parsed.data);
      res.json({ ok: true, group });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.delete("/admin/api/full-builds", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const id = typeof req.query.id === "string" ? req.query.id.trim() : "";
    if (!id || !deps.remoteNodesStore.deleteFullBuild(id)) {
      res.status(404).json({ error: "全量源码构建组不存在" });
      return;
    }
    res.json({ ok: true, removed: id });
  });

  app.patch("/admin/api/full-builds/schedule", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteNodesStore) {
      res.status(501).json({ error: "Remote build nodes store not enabled" });
      return;
    }
    const body = req.body as { groupId?: string; scheduleTime?: string };
    const groupId = typeof body?.groupId === "string" ? body.groupId.trim() : "";
    const scheduleTime = typeof body?.scheduleTime === "string" ? body.scheduleTime.trim() : "";
    if (!groupId) {
      res.status(400).json({ error: "缺少 groupId" });
      return;
    }
    try {
      const updated = deps.remoteNodesStore.updateFullBuildSchedule(groupId, { scheduleTime });
      if (!updated) {
        res.status(404).json({ error: "全量源码构建组不存在" });
        return;
      }
      res.json({ ok: true, group: updated });
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });

  app.post("/admin/api/full-builds/run", async (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    if (!deps.remoteScipRunner) {
      res.status(501).json({ error: "Remote SCIP runner not enabled" });
      return;
    }
    const body = req.body as {
      groupId?: string;
      skipBuild?: boolean;
      onlyRepoId?: string;
      sample?: number;
    };
    const groupId = typeof body?.groupId === "string" ? body.groupId.trim() : "";
    if (!groupId) {
      res.status(400).json({ error: "缺少 groupId" });
      return;
    }
    const sample =
      typeof body?.sample === "number" && Number.isFinite(body.sample) && body.sample > 0
        ? Math.floor(body.sample)
        : undefined;
    const onlyRepoId =
      typeof body?.onlyRepoId === "string" && body.onlyRepoId.trim()
        ? body.onlyRepoId.trim()
        : undefined;
    const skipBuild = Boolean(body?.skipBuild);
    const wait = req.query.wait === "true";

    try {
      const promise = deps.remoteScipRunner.triggerFullBuildGroup(groupId, {
        skipBuild,
        onlyRepoId,
        sample,
      });
      if (wait) {
        const job = await promise;
        res.json({ ok: job.state === "completed", job });
      } else {
        void promise;
        res.status(202).json({ ok: true, started: groupId });
      }
    } catch (err) {
      res.status(400).json({ error: err instanceof Error ? err.message : String(err) });
    }
  });
}
