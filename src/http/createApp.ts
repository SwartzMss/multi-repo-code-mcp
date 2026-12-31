import express, { type Express, type Request, type Response } from "express";
import { IpAttemptLimiter, resolveWebSession } from "../auth/adminSession.js";
import { MetricsRegistry } from "./metrics.js";
import { UserRateLimiter } from "./rateLimit.js";
import { registerAiRoutes } from "./routes/aiRoutes.js";
import { registerMcpRoutes } from "./routes/mcpRoutes.js";
import { registerPortalRoutes } from "./routes/portalRoutes.js";
import { registerRemoteRoutes } from "./routes/remoteRoutes.js";
import { registerRepoRoutes, registerScipUploadRoute } from "./routes/repoRoutes.js";
import {
  inferRepoId,
  inferRepoProvider,
  normalizeRemoteUrl,
  type AppDependencies,
  type RouteContext,
} from "./routes/routeContext.js";
import { registerSettingsRoutes } from "./routes/settingsRoutes.js";

export { inferRepoId, inferRepoProvider, normalizeRemoteUrl, type AppDependencies };

export function createApp(deps: AppDependencies): Express {
  const app = express();
  const metrics = deps.metrics ?? new MetricsRegistry();
  const rateLimiter = deps.rateLimiter ?? new UserRateLimiter(deps.config.rateLimitRpm);
  const loginLimiter = new IpAttemptLimiter(10, 5 * 60_000);
  const tokenTestLimiter = new IpAttemptLimiter(30, 60_000);

  const ctx: RouteContext = {
    deps,
    metrics,
    rateLimiter,
    loginLimiter,
    tokenTestLimiter,
    getClientIp(req: Request): string {
      return (
        (typeof req.headers["x-forwarded-for"] === "string"
          ? req.headers["x-forwarded-for"].split(",")[0].trim()
          : undefined) ||
        req.ip ||
        req.socket.remoteAddress ||
        "unknown"
      );
    },
    requireAdmin(req: Request, res: Response): boolean {
      const session = resolveWebSession(req, deps.config);
      if (session.role === "admin") return true;
      res.status(401).json({
        error: "需要管理员登录才能执行此操作",
        code: "ADMIN_AUTH_REQUIRED",
      });
      return false;
    },
  };

  // Raw binary body parser exclusively for CI .scip artifact uploads (must precede express.json)
  registerScipUploadRoute(app, ctx);

  app.use(express.json({ limit: "2mb" }));

  registerPortalRoutes(app, ctx);
  registerRemoteRoutes(app, ctx);
  registerRepoRoutes(app, ctx);
  registerSettingsRoutes(app, ctx);
  registerAiRoutes(app, ctx);
  registerMcpRoutes(app, ctx);

  return app;
}
