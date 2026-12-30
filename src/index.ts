import "dotenv/config";
import path from "node:path";
import { AuditLogger } from "./auth/audit.js";
import { AuthService } from "./auth/authService.js";
import { PermissionCache } from "./auth/permissionCache.js";
import { LruCache } from "./cache/lruCache.js";
import { CallGraphStore } from "./code/callGraph.js";
import { RepoRegistry } from "./code/repoRegistry.js";
import { ScipIndexStore } from "./code/scipStore.js";
import { loadAppConfig, loadRepoConfigs, loadStaticTokens } from "./config.js";
import { createApp } from "./http/createApp.js";
import { MetricsRegistry } from "./http/metrics.js";
import { UserRateLimiter } from "./http/rateLimit.js";
import { GitHubProvider } from "./providers/githubProvider.js";
import { GitLabProvider } from "./providers/gitlabProvider.js";
import type { GitAuthProvider } from "./providers/gitProvider.js";
import { StaticAuthProvider } from "./providers/staticProvider.js";
import { LocalSearchBackend } from "./search/localBackend.js";
import { RemoteNodesStore } from "./remote/remoteNodesStore.js";
import { RemoteScipRunner } from "./remote/remoteScipRunner.js";
import { SearchService } from "./search/searchService.js";
import { ZoektSearchBackend } from "./search/zoektBackend.js";
import { GitCredentialsStore } from "./storage/gitCredentialsStore.js";
import { SystemSettingsStore } from "./storage/systemSettingsStore.js";
import { RefreshManager } from "./sync/refreshManager.js";

function buildProviders(config: ReturnType<typeof loadAppConfig>): GitAuthProvider[] {
  const providers: GitAuthProvider[] = [];
  for (const name of config.authProviders) {
    if (name === "gitlab") {
      providers.push(new GitLabProvider({ baseUrl: config.gitlabUrl }));
    } else if (name === "github") {
      providers.push(new GitHubProvider({ apiUrl: config.githubApiUrl }));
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
  const contentCache = new LruCache<unknown>({
    maxEntries: 2000,
    maxBytes: 64 * 1024 * 1024, // 64 MB immutable commit-content cache
  });
  const systemSettingsStore = new SystemSettingsStore(config.systemSettingsPath, config);
  const gitCredentialsStore = new GitCredentialsStore(
    config.gitCredentialsConfigPath,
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
  const remoteScipRunner = new RemoteScipRunner(remoteNodesStore, scipStore, {
    getRepoConfig: (repoId) => registry.getConfig(repoId),
    gitCredentialsStore,
    gitCredentials: {
      gitlabDeployToken: config.gitlabDeployToken,
      gitlabDeployUser: config.gitlabDeployUser,
      githubDeployToken: config.githubDeployToken,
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
    refreshManager,
    remoteNodesStore,
    remoteScipRunner,
    gitCredentialsStore,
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

  const shutdown = (signal: string) => {
    console.log(`[multi-repo-code-mcp] received ${signal}, shutting down gracefully...`);
    refreshManager.stop();
    remoteScipRunner.stop();
    server.close(() => {
      try {
        scipStore.close();
        callGraphStore.close();
        audit.close();
      } catch {
        // ignore close errors during exit
      }
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10_000).unref();
  };

  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("SIGTERM", () => shutdown("SIGTERM"));
}

main().catch((err) => {
  console.error("[multi-repo-code-mcp] fatal:", err);
  process.exit(1);
});
