import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express, { type Express, type Request, type Response } from "express";
import { z } from "zod";
import {
  clearAdminSessionCookie,
  createSignedSessionToken,
  IpAttemptLimiter,
  resolveWebSession,
  safeTextEqual,
  setAdminSessionCookie,
} from "../auth/adminSession.js";
import type { AuditLogger } from "../auth/audit.js";
import type { AuthService } from "../auth/authService.js";
import type { LruCache } from "../cache/lruCache.js";
import type { CallGraphStore } from "../code/callGraph.js";
import {
  readSafeRepoFileTextAsync,
  resolveSafeRepoPath,
  sliceTextLines,
} from "../code/fsGuard.js";
import {
  hasGitRepo,
  readGitFileAtRefAsync,
  resolveGitRefAsync,
  resolveTrackedBranchesAsync,
  sanitizeGitRelPath,
} from "../code/gitObjects.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { ScipIndexStore } from "../code/scipStore.js";
import {
  assertSafeRepoId,
  loadRepoConfigs,
  writeReposConfigAtomic,
  type AppConfig,
} from "../config.js";
import { createCodeMcpServer } from "../mcp/createMcpServer.js";
import type { EmailNotificationService } from "../notify/emailService.js";
import type { RemoteNodesStore } from "../remote/remoteNodesStore.js";
import type { RemoteScipRunner } from "../remote/remoteScipRunner.js";
import { resolveGitLabRepoOrigin } from "../providers/gitlabProvider.js";
import type { SearchService } from "../search/searchService.js";
import type { EmailSettingsStore } from "../storage/emailSettingsStore.js";
import type { GitCredentialsStore } from "../storage/gitCredentialsStore.js";
import type { PlatformsStore } from "../storage/platformsStore.js";
import type { SystemSettingsStore } from "../storage/systemSettingsStore.js";
import { detectRemoteBranches } from "../sync/gitSync.js";
import type { RefreshManager } from "../sync/refreshManager.js";
import type { RefreshJobProgress, RemoteScipJob, RepoConfig } from "../types.js";
import { renderAdminUiHtml, resolvePortalPublicDir } from "./adminUi.js";
import { MetricsRegistry } from "./metrics.js";
import { UserRateLimiter } from "./rateLimit.js";

export interface AppDependencies {
  config: AppConfig;
  registry: RepoRegistry;
  authService: AuthService;
  searchService: SearchService;
  audit: AuditLogger;
  scipStore?: ScipIndexStore;
  callGraphStore?: CallGraphStore;
  refreshManager?: RefreshManager;
  remoteNodesStore?: RemoteNodesStore;
  remoteScipRunner?: RemoteScipRunner;
  gitCredentialsStore?: GitCredentialsStore;
  platformsStore?: PlatformsStore;
  emailSettingsStore?: EmailSettingsStore;
  emailService?: EmailNotificationService;
  systemSettingsStore?: SystemSettingsStore;
  metrics?: MetricsRegistry;
  rateLimiter?: UserRateLimiter;
  contentCache?: LruCache<unknown>;
}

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

type AuthenticatedRequest = Request & { auth?: AuthInfo };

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

function extractBearerToken(req: Request): string | undefined {
  const header = req.headers.authorization;
  if (header && /^Bearer\s+/i.test(header)) {
    return header.replace(/^Bearer\s+/i, "").trim();
  }
  const privateToken = req.headers["private-token"];
  if (typeof privateToken === "string" && privateToken.trim()) {
    return privateToken.trim();
  }
  return undefined;
}

/**
 * Automatically detects the Git hosting platform from the remote URL:
 * - Empty remoteUrl -> "local"
 * - Any remote Git URL -> "gitlab"
 */
export function inferRepoProvider(
  remoteUrl: string | undefined,
  _config?: Pick<AppConfig, "gitlabUrl" | "authProviders">
): "gitlab" | "local" {
  const trimmed = remoteUrl?.trim();
  if (!trimmed) return "local";
  return "gitlab";
}

/**
 * Cleans browser-pasted GitLab web URLs (e.g. `/-/tree/main` or `/tree/main`)
 * back to a cloneable Git URL without touching valid `.git` endpoints.
 */
export function normalizeRemoteUrl(rawUrl: string | undefined): string | undefined {
  const trimmed = rawUrl?.trim();
  if (!trimmed) return undefined;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      let pathname = parsed.pathname.replace(/\/+$/, "");
      pathname = pathname.replace(/\/-\/.*$/, "");
      pathname = pathname.replace(/\/(tree|blob|commits?)\/.*$/, "");
      parsed.pathname = pathname || "/";
      parsed.search = "";
      parsed.hash = "";
      return parsed.toString().replace(/\/+$/, "");
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/**
 * Automatically derives a readable, path-based repository ID (e.g. `root/test` or
 * `team/sub/order-service`) from a Git Remote URL (HTTP/HTTPS/SSH/SCP) or local folder path.
 */
export function inferRepoId(remoteUrl?: string, localPath?: string): string | undefined {
  const cleanRemote = normalizeRemoteUrl(remoteUrl);
  if (cleanRemote) {
    let rawPath = "";
    const scpMatch = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(cleanRemote);
    if (scpMatch && !/^https?$/i.test(scpMatch[1]) && !/^ssh$/i.test(scpMatch[1]) && !/^git$/i.test(scpMatch[1])) {
      rawPath = scpMatch[2];
    } else {
      try {
        rawPath = new URL(cleanRemote).pathname;
      } catch {
        rawPath = cleanRemote;
      }
    }

    const candidate = rawPath
      .trim()
      .replace(/^\/+|\/+$/g, "")
      .replace(/\/-\/.*$/, "")
      .replace(/\.git$/i, "")
      .replace(/^\/+|\/+$/g, "");

    if (candidate) {
      return assertSafeRepoId(candidate);
    }
  }

  const cleanLocal = localPath?.trim();
  if (cleanLocal) {
    const normalized = cleanLocal.replace(/\\/g, "/").replace(/\/+$/, "");
    const base = normalized.split("/").filter(Boolean).pop();
    if (base) {
      return assertSafeRepoId(base);
    }
  }

  return undefined;
}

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

export function createApp(deps: AppDependencies): Express {
  const app = express();
  const metrics = deps.metrics ?? new MetricsRegistry();
  const rateLimiter = deps.rateLimiter ?? new UserRateLimiter(deps.config.rateLimitRpm);
  const loginLimiter = new IpAttemptLimiter(10, 5 * 60_000);
  const tokenTestLimiter = new IpAttemptLimiter(30, 60_000);

  function getClientIp(req: Request): string {
    return (
      (typeof req.headers["x-forwarded-for"] === "string"
        ? req.headers["x-forwarded-for"].split(",")[0].trim()
        : undefined) ||
      req.ip ||
      req.socket.remoteAddress ||
      "unknown"
    );
  }

  function requireAdmin(req: Request, res: Response): boolean {
    const session = resolveWebSession(req, deps.config);
    if (session.role === "admin") return true;
    res.status(401).json({
      error: "需要管理员登录才能执行此操作",
      code: "ADMIN_AUTH_REQUIRED",
    });
    return false;
  }

  // Raw binary body parser exclusively for CI .scip artifact uploads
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

  app.use(express.json({ limit: "2mb" }));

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
    const branch = typeof req.query.branch === "string" && req.query.branch.trim()
      ? req.query.branch.trim()
      : undefined;
    const variant = typeof req.query.variant === "string" && req.query.variant.trim()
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

      // Symbol mode: SCIP L2 + platformMatrix + crossRepoSymbols + fallback search for non-SCIP repos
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
    const branch = typeof req.query.branch === "string" && req.query.branch.trim()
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

    const effectiveGitlabUrl = (() => {
      if (deps.config.gitlabUrl !== "https://gitlab.com") return deps.config.gitlabUrl;
      const firstGitlab = configs.find((r) => r.provider === "gitlab" && r.remoteUrl && /^https?:\/\//i.test(r.remoteUrl));
      return firstGitlab ? resolveGitLabRepoOrigin(firstGitlab, deps.config.gitlabUrl) : deps.config.gitlabUrl;
    })();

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

  // Interactive Knowledge Graph / Call Graph API (auto-prefers SCIP L2 when available, with L1 fallback)
  app.get("/admin/api/graph", (req: Request, res: Response) => {
    if (!deps.callGraphStore && !deps.scipStore) {
      res.status(501).json({ error: "Call graph and SCIP stores are not enabled" });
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
    const requestedBranch = typeof req.query.branch === "string" ? req.query.branch.trim() : "";
    const defaultBr = repoCfg.defaultBranch ?? "main";
    const branch =
      requestedBranch ||
      indexed.find((b) => b.branch === defaultBr)?.branch ||
      scipIndexedBranches.find((b) => b === defaultBr) ||
      indexed[0]?.branch ||
      scipIndexedBranches[0] ||
      defaultBr;

    const mode = req.query.mode === "file" ? "file" : "call";
    const rawSource = typeof req.query.source === "string" ? req.query.source.trim().toLowerCase() : "auto";
    const sourcePref: "auto" | "scip" | "l1" =
      rawSource === "scip" || rawSource === "l1" ? rawSource : "auto";
    const requestedVariant = typeof req.query.variant === "string" ? req.query.variant.trim() : undefined;
    const focusSymbol = typeof req.query.symbol === "string" ? req.query.symbol.trim() : undefined;
    const rawLimit = typeof req.query.limit === "string" ? Number(req.query.limit) : 60;
    const maxNodes = Number.isFinite(rawLimit) ? rawLimit : 60;

    const availableVariants = deps.scipStore?.listRepoVariants(repoId, branch) ?? [];
    const hasScip = availableVariants.length > 0;

    // Prefer compiler-exact SCIP L2 graph when available and requested (auto or scip)
    if (hasScip && sourcePref !== "l1" && deps.scipStore) {
      const scipGraph = deps.scipStore.getBranchGraph(repoId, branch, {
        focusSymbol,
        maxNodes,
        mode,
        variant: requestedVariant,
      });
      if (scipGraph && (sourcePref === "scip" || scipGraph.nodes.length > 0)) {
        res.json({ ...scipGraph, indexed: true, hasScip: true });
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

  // --- Admin-Only Remote Linux Build Nodes & One-Click Remote SCIP L2 Indexing ---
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

  app.get("/admin/api/scip-jobs", (req: Request, res: Response) => {
    if (!requireAdmin(req, res)) return;
    res.json({ jobs: deps.remoteScipRunner?.getJobs(30) ?? [] });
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
    const onlyRepoId = typeof body?.onlyRepoId === "string" && body.onlyRepoId.trim()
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
        // If editing an existing cloned repo and remote is temporarily unreachable, fall back to local git refs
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

    // If defaultBranch was not explicitly provided, probe remote HEAD automatically (never hardcode "main")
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
    const configs = deps.registry.getAllConfigs();
    const effectiveGitlabUrl = (() => {
      if (deps.config.gitlabUrl !== "https://gitlab.com") return deps.config.gitlabUrl;
      const firstGitlab = configs.find(
        (r) => r.provider === "gitlab" && r.remoteUrl && /^https?:\/\//i.test(r.remoteUrl)
      );
      return firstGitlab
        ? resolveGitLabRepoOrigin(firstGitlab, deps.config.gitlabUrl)
        : deps.config.gitlabUrl;
    })();

    res.json({
      settings,
      schedule,
      runtime: {
        gitlabUrl: effectiveGitlabUrl,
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
    const configs = deps.registry.getAllConfigs();
    const effectiveGitlabUrl = (() => {
      if (deps.config.gitlabUrl !== "https://gitlab.com") return deps.config.gitlabUrl;
      const firstGitlab = configs.find(
        (r) => r.provider === "gitlab" && r.remoteUrl && /^https?:\/\//i.test(r.remoteUrl)
      );
      return firstGitlab
        ? resolveGitLabRepoOrigin(firstGitlab, deps.config.gitlabUrl)
        : deps.config.gitlabUrl;
    })();
    const result = await deps.gitCredentialsStore.verifyCredential(id, {
      gitlabUrl: effectiveGitlabUrl,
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

  // Health probe
  app.get("/healthz", (_req: Request, res: Response) => {
    const totals = deps.callGraphStore?.getTotals();
    const cacheStats = deps.contentCache?.getStats();
    res.json({
      status: "ok",
      configuredRepos: deps.registry.getAllConfigs().length,
      indexedBranches: totals?.totalBranches ?? 0,
      scipIndexedRepos: deps.scipStore?.countIndexedDistinctRepos() ?? 0,
      activeRefreshJobs: deps.refreshManager?.getActiveJobCount() ?? 0,
      authSingleflightCoalesced: deps.authService.getCoalescedCount(),
      lruCache: cacheStats,
      searchBackend: deps.config.searchBackend,
      authProviders: deps.config.authProviders,
    });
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

  // Stateless Streamable HTTP MCP Endpoint
  app.post("/mcp", async (req: AuthenticatedRequest, res: Response) => {
    const token = extractBearerToken(req);
    if (!token) {
      metrics.recordAuth("none", "unauthorized");
      res.setHeader("WWW-Authenticate", "Bearer");
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Missing Authorization: Bearer <token>" },
        id: null,
      });
      return;
    }

    const providerHint =
      typeof req.headers["x-git-provider"] === "string"
        ? req.headers["x-git-provider"]
        : undefined;

    const authContext = await deps.authService.authenticate(token, providerHint);
    if (!authContext) {
      metrics.recordAuth(providerHint ?? "auto", "unauthorized");
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Invalid or expired token" },
        id: null,
      });
      return;
    }

    const limitCheck = rateLimiter.check(authContext.userId);
    if (!limitCheck.allowed) {
      metrics.recordAuth(authContext.provider, "rate_limited");
      res.setHeader("Retry-After", String(limitCheck.retryAfterSeconds));
      res.status(429).json({
        jsonrpc: "2.0",
        error: {
          code: -32002,
          message: `Rate limit exceeded; retry after ${limitCheck.retryAfterSeconds}s`,
        },
        id: null,
      });
      return;
    }

    metrics.recordAuth(authContext.provider, "ok");

    req.auth = {
      token,
      clientId: authContext.userId,
      scopes: ["code:read"],
      extra: { authContext },
    };

    const mcpServer = createCodeMcpServer({
      registry: deps.registry,
      searchService: deps.searchService,
      audit: deps.audit,
      maxReadLines: deps.config.maxReadLines,
      scipStore: deps.scipStore,
      callGraphStore: deps.callGraphStore,
      refreshManager: deps.refreshManager,
      metrics,
      contentCache: deps.contentCache,
    });

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      void transport.close();
      void mcpServer.close();
    });

    try {
      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: {
            code: -32603,
            message: err instanceof Error ? err.message : "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  app.get("/mcp", (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless Streamable HTTP mode" },
      id: null,
    });
  });

  app.delete("/mcp", (_req: Request, res: Response) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed in stateless Streamable HTTP mode" },
      id: null,
    });
  });

  return app;
}
