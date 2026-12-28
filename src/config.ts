import fs from "node:fs";
import path from "node:path";
import type { RepoConfig } from "./types.js";

export interface StaticTokenRule {
  token: string;
  userId: string;
  username?: string;
  /** Canonical repo IDs or ["*"] for all configured repos */
  repos: string[];
}

export interface AppConfig {
  port: number;
  host: string;
  /** Base directory where synced git repositories live */
  reposDir: string;
  /** Directory where imported SCIP symbol indexes are persisted */
  scipDir: string;
  /** Directory where per-branch code knowledge & call graph snapshots are persisted */
  graphsDir: string;
  /** Path to repos JSON registry */
  reposConfigPath: string;
  /** Search backend: "zoekt" | "ripgrep" | "auto" */
  searchBackend: "zoekt" | "ripgrep" | "auto";
  /** Zoekt webserver URL, e.g. http://localhost:6070 */
  zoektUrl: string;
  /** Enabled auth providers in priority order, e.g. ["gitlab", "github", "static"] */
  authProviders: Array<"gitlab" | "github" | "static">;
  /** GitLab base URL (self-hosted or https://gitlab.com) */
  gitlabUrl: string;
  /** Optional GitLab deploy token / PAT for server-side git clone/fetch */
  gitlabDeployToken?: string;
  gitlabDeployUser?: string;
  /** GitHub API base URL (https://api.github.com or GHES https://github.corp/api/v3) */
  githubApiUrl: string;
  /** Optional GitHub deploy token for server-side git clone/fetch */
  githubDeployToken?: string;
  /** Optional path to static tokens JSON (for local dev or internal service testing) */
  staticTokensPath?: string;
  /** Optional webhook secret for POST /webhooks/git */
  webhookSecret?: string;
  /** Admin token for /admin/* endpoints (defaults to webhookSecret) */
  adminToken?: string;
  /** Per-user rate limit in requests per minute (0 disables) */
  rateLimitRpm: number;
  /** Permission cache TTL in milliseconds */
  permissionCacheTtlMs: number;
  /** Max lines returned per read_file call */
  maxReadLines: number;
  /** Optional OAuth authorization server issuer URL for RFC 9728 metadata */
  oauthAuthorizationServer?: string;
  /** Public base URL of this MCP server (for RFC 9728 resource URL) */
  publicBaseUrl?: string;
  /** Sync interval in minutes (0 disables background sync loop) */
  syncIntervalMinutes: number;
  /** Scheduled knowledge/call-graph refresh interval in minutes (0 disables) */
  refreshIntervalMinutes: number;
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cwd = process.cwd();
  const providersRaw = env.AUTH_PROVIDERS ?? "gitlab,github,static";
  const authProviders = providersRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter(
      (s): s is "gitlab" | "github" | "static" =>
        s === "gitlab" || s === "github" || s === "static"
    );

  return {
    port: Number(env.PORT ?? 3100),
    host: env.HOST ?? "0.0.0.0",
    reposDir: path.resolve(env.REPOS_DIR ?? path.join(cwd, "data", "repos")),
    scipDir: path.resolve(env.SCIP_DIR ?? path.join(cwd, "data", "scip")),
    graphsDir: path.resolve(env.GRAPHS_DIR ?? path.join(cwd, "data", "graphs")),
    reposConfigPath: path.resolve(
      env.REPOS_CONFIG_PATH ?? path.join(cwd, "config", "repos.json")
    ),
    searchBackend: (env.SEARCH_BACKEND as AppConfig["searchBackend"]) ?? "auto",
    zoektUrl: (env.ZOEKT_URL ?? "http://127.0.0.1:6070").replace(/\/+$/, ""),
    authProviders: authProviders.length > 0 ? authProviders : ["gitlab", "github"],
    gitlabUrl: (env.GITLAB_URL ?? "https://gitlab.com").replace(/\/+$/, ""),
    gitlabDeployToken: env.GITLAB_DEPLOY_TOKEN || undefined,
    gitlabDeployUser: env.GITLAB_DEPLOY_USER || "oauth2",
    githubApiUrl: (env.GITHUB_API_URL ?? "https://api.github.com").replace(/\/+$/, ""),
    githubDeployToken: env.GITHUB_DEPLOY_TOKEN || undefined,
    staticTokensPath: env.STATIC_TOKENS_PATH
      ? path.resolve(env.STATIC_TOKENS_PATH)
      : undefined,
    webhookSecret: env.WEBHOOK_SECRET || undefined,
    adminToken: env.ADMIN_TOKEN || env.WEBHOOK_SECRET || undefined,
    rateLimitRpm: Number(env.RATE_LIMIT_RPM ?? 120),
    permissionCacheTtlMs: Number(env.PERMISSION_CACHE_TTL_MS ?? 5 * 60 * 1000),
    maxReadLines: Math.min(Math.max(Number(env.MAX_READ_LINES ?? 300), 20), 1000),
    oauthAuthorizationServer: env.OAUTH_AUTHORIZATION_SERVER || undefined,
    publicBaseUrl: env.PUBLIC_BASE_URL || undefined,
    syncIntervalMinutes: Number(env.SYNC_INTERVAL_MINUTES ?? 0),
    refreshIntervalMinutes: Number(env.REFRESH_INTERVAL_MINUTES ?? env.SYNC_INTERVAL_MINUTES ?? 0),
  };
}

export function loadRepoConfigs(configPath: string): RepoConfig[] {
  if (!fs.existsSync(configPath)) {
    return [];
  }
  const raw = fs.readFileSync(configPath, "utf8");
  const parsed = JSON.parse(raw) as { repos?: RepoConfig[] } | RepoConfig[];
  const list = Array.isArray(parsed) ? parsed : parsed.repos ?? [];
  return list.map((r) => {
    const defaultBranch = r.defaultBranch ?? "main";
    const trackedBranches =
      r.trackedBranches && r.trackedBranches.length > 0
        ? [...new Set([defaultBranch, ...r.trackedBranches.map((b) => b.trim()).filter(Boolean)])]
        : [defaultBranch];
    return {
      ...r,
      id: r.id.replace(/^\/+|\/+$/g, ""),
      providerPath: (r.providerPath ?? r.id).replace(/^\/+|\/+$/g, ""),
      defaultBranch,
      trackedBranches,
      languages: r.languages ?? [],
      visibility: r.visibility ?? "private",
      enabled: r.enabled !== false,
    };
  });
}

export function loadStaticTokens(filePath?: string): StaticTokenRule[] {
  if (!filePath || !fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as { tokens?: StaticTokenRule[] } | StaticTokenRule[];
  return Array.isArray(parsed) ? parsed : parsed.tokens ?? [];
}
