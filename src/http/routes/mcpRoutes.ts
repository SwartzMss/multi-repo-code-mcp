import type { AuthInfo } from "@modelcontextprotocol/sdk/server/auth/types.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import type { Express, Request, Response } from "express";
import { createCodeMcpServer } from "../../mcp/createMcpServer.js";
import { extractBearerToken, type RouteContext } from "./routeContext.js";

type AuthenticatedRequest = Request & { auth?: AuthInfo };

/**
 * Registers the health probe (`/healthz`) and stateless Streamable HTTP MCP endpoint (`/mcp`).
 */
export function registerMcpRoutes(app: Express, ctx: RouteContext): void {
  const { deps, metrics, rateLimiter } = ctx;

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
      buildDepsStore: deps.buildDepsStore,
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
}
