import "dotenv/config";
import path from "node:path";
import { AiAgentService } from "./ai/aiAgentService.js";
import { AuditLogger } from "./auth/audit.js";
import { AuthService } from "./auth/authService.js";
import { PermissionCache } from "./auth/permissionCache.js";
import { LruCache } from "./cache/lruCache.js";
import { BuildDepsStore } from "./code/buildDepsStore.js";
import { CallGraphStore } from "./code/callGraph.js";
import { RepoRegistry } from "./code/repoRegistry.js";
import { ScipIndexStore } from "./code/scipStore.js";
import { loadAppConfig, loadRepoConfigs, loadStaticTokens } from "./config.js";
import { createApp } from "./http/createApp.js";
import { MetricsRegistry } from "./http/metrics.js";
import { UserRateLimiter } from "./http/rateLimit.js";
import { EmailNotificationService } from "./notify/emailService.js";
import { GitLabProvider } from "./providers/gitlabProvider.js";
import type { GitAuthProvider } from "./providers/gitProvider.js";
import { StaticAuthProvider } from "./providers/staticProvider.js";
import { LocalSearchBackend } from "./search/localBackend.js";
import { RemoteNodesStore } from "./remote/remoteNodesStore.js";
import { RemoteScipRunner } from "./remote/remoteScipRunner.js";
import { SearchService } from "./search/searchService.js";
import { ZoektSearchBackend } from "./search/zoektBackend.js";
import { AiSettingsStore } from "./storage/aiSettingsStore.js";
import { EmailSettingsStore } from "./storage/emailSettingsStore.js";
import { GitCredentialsStore } from "./storage/gitCredentialsStore.js";
import { PlatformsStore } from "./storage/platformsStore.js";
import { SystemSettingsStore } from "./storage/systemSettingsStore.js";
import { RefreshManager } from "./sync/refreshManager.js";

function buildProviders(config: ReturnType<typeof loadAppConfig>): GitAuthProvider[] {
  const providers: GitAuthProvider[] = [];
  for (const name of config.authProviders) {
    if (name === "gitlab") {
      providers.push(new GitLabProvider({ baseUrl: config.gitlabUrl }));
    } else if (name === "static") {
      const rules = loadStaticTokens(config.staticTokensPath);
      if (rules.length > 0) {
        providers.push(new StaticAuthProvider(rules));
      }
    }
  }
  return providers;
}

async function main(): Promise<void> {
  const config = loadAppConfig();
  const repoConfigs = loadRepoConfigs(config.reposConfigPath);
  const registry = new RepoRegistry(config.reposDir, repoConfigs);
  const scipStore = new ScipIndexStore(config.scipDir);
  const callGraphStore = new CallGraphStore(config.graphsDir);
  const buildDepsStore = new BuildDepsStore(config.graphsDir);
  const contentCache = new LruCache<unknown>({
    maxEntries: 2000,
    maxBytes: 64 * 1024 * 1024, // 64 MB immutable commit-content cache
  });
  const systemSettingsStore = new SystemSettingsStore(config.systemSettingsPath, config);
  const gitCredentialsStore = new GitCredentialsStore(
    config.gitCredentialsConfigPath,
    config.adminSessionSecret
  );
  const platformsStore = new PlatformsStore(config.platformsConfigPath);
  const emailSettingsStore = new EmailSettingsStore(
    config.emailSettingsPath,
    config.adminSessionSecret
  );
  const emailService = new EmailNotificationService(emailSettingsStore);
  const aiSettingsStore = new AiSettingsStore(
    config.aiSettingsPath,
    config.adminSessionSecret
  );
  const refreshManager = new RefreshManager(registry, callGraphStore, config, {
    contentCache,
    gitCredentialsStore,
  });
  refreshManager.applySchedule(systemSettingsStore.get());
  const remoteNodesStore = new RemoteNodesStore(
    config.remoteNodesConfigPath,
    config.adminSessionSecret
  );
  const aiAgentService = new AiAgentService(aiSettingsStore, {
    remoteNodesStore,
    registry,
    platformsStore,
  });
  const remoteScipRunner = new RemoteScipRunner(remoteNodesStore, scipStore, {
    buildDepsStore,
    getRepoConfig: (repoId) => registry.getConfig(repoId),
    gitCredentialsStore,
    platformsStore,
    gitCredentials: {
      gitlabDeployToken: config.gitlabDeployToken,
      gitlabDeployUser: config.gitlabDeployUser,
    },
    onScipImported: ({ repoId }) => {
      refreshManager.notifyReposChanged();
      if (systemSettingsStore.get().scipAutoRefreshLocalRepo && registry.getConfig(repoId)) {
        void refreshManager.refreshRepo(repoId, { trigger: "scheduled", force: false }).catch(() => {
          // refresh errors are recorded in job progress
        });
      }
    },
  });
  remoteScipRunner.startScheduler();
  remoteScipRunner.on("scip_job_finished", (job) => {
    void emailService.notifyScipJobFailure(job).catch(() => {});
  });
  refreshManager.on("job_finished", (job) => {
    void emailService.notifyRefreshJobFailure(job).catch(() => {});
  });

  const providers = buildProviders(config);
  const permissionCache = new PermissionCache(config.permissionCacheTtlMs);
  const authService = new AuthService(
    providers,
    () => registry.getAllConfigs(),
    permissionCache
  );

  const zoekt = new ZoektSearchBackend(config.zoektUrl, registry);
  const local = new LocalSearchBackend(registry);
  const searchService = new SearchService(config.searchBackend, zoekt, local);
  const audit = new AuditLogger(undefined, 200, {
    dbPath: path.join(config.graphsDir, "audit.sqlite"),
  });
  const metrics = new MetricsRegistry();
  const rateLimiter = new UserRateLimiter(config.rateLimitRpm);

  const app = createApp({
    config,
    registry,
    authService,
    searchService,
    audit,
    scipStore,
    callGraphStore,
    buildDepsStore,
    refreshManager,
    remoteNodesStore,
    remoteScipRunner,
    gitCredentialsStore,
    platformsStore,
    emailSettingsStore,
    emailService,
    aiSettingsStore,
    aiAgentService,
    systemSettingsStore,
    metrics,
    rateLimiter,
    contentCache,
  });

  const server = app.listen(config.port, config.host, () => {
    const totals = callGraphStore.getTotals();
    const authHint = config.adminAuthEnabled
      ? config.usingDefaultAdminPassword
        ? `admin=${config.adminUsername} (default password)`
        : `admin=${config.adminUsername}`
      : "adminAuth=disabled";
    console.log(
      `[multi-repo-code-mcp] Portal: http://${config.host}:${config.port}/ | MCP: http://${config.host}:${config.port}/mcp ` +
        `(repos=${repoConfigs.length}, branches=${totals.totalBranches}, ` +
        `scip=${scipStore.countIndexedDistinctRepos()}, schedule=${refreshManager.getScheduleInfo().intervalMinutes}m, ${authHint}, sqlite=WAL)`
    );
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`[multi-repo-code-mcp] received ${signal}, shutting down gracefully...`);
    refreshManager.stop();
    remoteScipRunner.stop();
    server.close(() => {
      try {
        scipStore.close();
        callGraphStore.close();
        buildDepsStore.close();
        audit.close();
      } catch {
        // ignore close errors during exit
      }
      process.exit(0);
    });
    // Close long-lived SSE/keep-alive sockets so shutdown completes immediately and flushes SQLite WAL
    server.closeAllConnections?.();
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("unhandledRejection", (reason) => {
    console.error("[multi-repo-code-mcp] unhandled rejection:", reason);
  });
}

main().catch((err) => {
  console.error("[multi-repo-code-mcp] fatal:", err);
  process.exit(1);
});
