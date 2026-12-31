import crypto from "node:crypto";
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
  reposDir: string;
  scipDir: string;
  graphsDir: string;
  reposConfigPath: string;
  remoteNodesConfigPath: string;
  gitCredentialsConfigPath: string;
  platformsConfigPath: string;
  emailSettingsPath: string;
  aiSettingsPath: string;
  systemSettingsPath: string;
  searchBackend: "zoekt" | "ripgrep" | "auto";
  zoektUrl: string;
  authProviders: Array<"gitlab" | "static">;
  gitlabUrl: string;
  gitlabDeployToken?: string;
  gitlabDeployUser?: string;
  staticTokensPath?: string;
  adminToken?: string;
  adminUsername: string;
  adminPassword?: string;
  adminSessionSecret: string;
  adminAuthEnabled: boolean;
  usingDefaultAdminPassword: boolean;
  rateLimitRpm: number;
  permissionCacheTtlMs: number;
  maxReadLines: number;
  publicBaseUrl?: string;
  syncIntervalMinutes: number;
  refreshIntervalMinutes: number;
  gitFetchDepth: number;
}

const SAFE_REPO_ID_RE = /^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*$/;

/**
 * Validates and normalizes a canonical repository ID (e.g. "trade/order-service").
 * Rejects path traversal (".."), backslashes, control characters, or empty segments.
 */
export function assertSafeRepoId(rawId: string): string {
  const cleaned = rawId.trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned.length > 200 || !SAFE_REPO_ID_RE.test(cleaned)) {
    throw new Error(`Invalid repository ID: ${rawId}`);
  }
  const segments = cleaned.split("/");
  if (segments.some((s) => s === "." || s === "..")) {
    throw new Error(`Invalid repository ID (path traversal rejected): ${rawId}`);
  }
  return cleaned;
}

function parseIntWithDefault(raw: string | undefined, fallback: number, min = 0, max = Number.MAX_SAFE_INTEGER): number {
  if (raw === undefined || raw.trim() === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

export function loadAppConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const cwd = process.cwd();
  const providersRaw = env.AUTH_PROVIDERS ?? "gitlab,static";
  const authProviders = providersRaw
    .split(",")
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is "gitlab" | "static" => s === "gitlab" || s === "static");

  const searchRaw = (env.SEARCH_BACKEND ?? "auto").trim().toLowerCase();
  const searchBackend: AppConfig["searchBackend"] =
    searchRaw === "zoekt" || searchRaw === "ripgrep" || searchRaw === "auto"
      ? searchRaw
      : "auto";

  const syncIntervalMinutes = parseIntWithDefault(env.SYNC_INTERVAL_MINUTES, 0, 0, 1440);
  const adminUsername = env.ADMIN_USERNAME?.trim() || "admin";
  // If ADMIN_PASSWORD is omitted entirely, default to "admin123" so Guest/Admin RBAC works out of the box;
  // setting ADMIN_PASSWORD= (empty) explicitly disables password login.
  const adminPassword =
    env.ADMIN_PASSWORD === undefined
      ? "admin123"
      : env.ADMIN_PASSWORD.trim() || undefined;
  const adminToken = env.ADMIN_TOKEN?.trim() || undefined;
  const adminAuthEnabled = Boolean(adminPassword || adminToken);
  const usingDefaultAdminPassword = adminPassword === "admin123";
  const adminSessionSecret =
    env.ADMIN_SESSION_SECRET?.trim() ||
    crypto
      .createHash("sha256")
      .update(`${adminUsername}:${adminPassword ?? ""}:${adminToken ?? ""}:cmcp-session-v1`)
      .digest("hex");

  return {
    port: parseIntWithDefault(env.PORT, 8071, 0, 65535),
    host: env.HOST?.trim() || "0.0.0.0",
    reposDir: path.resolve(env.REPOS_DIR?.trim() || path.join(cwd, "data", "repos")),
    scipDir: path.resolve(env.SCIP_DIR?.trim() || path.join(cwd, "data", "scip")),
    graphsDir: path.resolve(env.GRAPHS_DIR?.trim() || path.join(cwd, "data", "graphs")),
    reposConfigPath: path.resolve(
      env.REPOS_CONFIG_PATH?.trim() || path.join(cwd, "config", "repos.json")
    ),
    remoteNodesConfigPath: path.resolve(
      env.REMOTE_NODES_CONFIG_PATH?.trim() || path.join(cwd, "config", "remote-nodes.json")
    ),
    gitCredentialsConfigPath: path.resolve(
      env.GIT_CREDENTIALS_CONFIG_PATH?.trim() || path.join(cwd, "config", "git-credentials.json")
    ),
    platformsConfigPath: path.resolve(
      env.PLATFORMS_CONFIG_PATH?.trim() || path.join(cwd, "config", "platforms.json")
    ),
    emailSettingsPath: path.resolve(
      env.EMAIL_SETTINGS_PATH?.trim() || path.join(cwd, "config", "email-settings.json")
    ),
    aiSettingsPath: path.resolve(
      env.AI_SETTINGS_PATH?.trim() || path.join(cwd, "config", "ai-settings.json")
    ),
    systemSettingsPath: path.resolve(
      env.SYSTEM_SETTINGS_PATH?.trim() || path.join(cwd, "config", "system-settings.json")
    ),
    searchBackend,
    zoektUrl: (env.ZOEKT_URL?.trim() || "http://127.0.0.1:6070").replace(/\/+$/, ""),
    authProviders: authProviders.length > 0 ? authProviders : ["gitlab", "static"],
    gitlabUrl: (env.GITLAB_URL?.trim() || "https://gitlab.com").replace(/\/+$/, ""),
    gitlabDeployToken: env.GITLAB_DEPLOY_TOKEN?.trim() || undefined,
    gitlabDeployUser: env.GITLAB_DEPLOY_USER?.trim() || "oauth2",
    staticTokensPath: env.STATIC_TOKENS_PATH?.trim()
      ? path.resolve(env.STATIC_TOKENS_PATH.trim())
      : undefined,
    adminToken,
    adminUsername,
    adminPassword,
    adminSessionSecret,
    adminAuthEnabled,
    usingDefaultAdminPassword,
    rateLimitRpm: parseIntWithDefault(env.RATE_LIMIT_RPM, 120, 0, 100_000),
    permissionCacheTtlMs: parseIntWithDefault(env.PERMISSION_CACHE_TTL_MS, 15 * 60 * 1000, 1000, 24 * 60 * 60 * 1000),
    maxReadLines: parseIntWithDefault(env.MAX_READ_LINES, 300, 20, 1000),
    publicBaseUrl: env.PUBLIC_BASE_URL?.trim() || undefined,
    syncIntervalMinutes,
    refreshIntervalMinutes: parseIntWithDefault(
      env.REFRESH_INTERVAL_MINUTES,
      syncIntervalMinutes,
      0,
      1440
    ),
    gitFetchDepth: parseIntWithDefault(env.GIT_FETCH_DEPTH, 1, 1, 500),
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
    const id = assertSafeRepoId(r.id);
    const defaultBranch = r.defaultBranch?.trim() || undefined;
    const cleanedTracked = (r.trackedBranches ?? []).map((b) => b.trim()).filter(Boolean);
    const trackedBranches =
      cleanedTracked.length > 0
        ? [...new Set(cleanedTracked)]
        : defaultBranch
          ? [defaultBranch]
          : [];
    return {
      ...r,
      id,
      providerPath: (r.providerPath ?? id).trim().replace(/^\/+|\/+$/g, ""),
      defaultBranch,
      trackedBranches,
      languages: r.languages ?? [],
      visibility: r.visibility ?? "private",
      enabled: r.enabled !== false,
    };
  });
}

export function writeReposConfigAtomic(configPath: string, repos: RepoConfig[]): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify({ repos }, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, configPath);
}

export function loadStaticTokens(filePath?: string): StaticTokenRule[] {
  if (!filePath || !fs.existsSync(filePath)) {
    return [];
  }
  const raw = fs.readFileSync(filePath, "utf8");
  const parsed = JSON.parse(raw) as { tokens?: StaticTokenRule[] } | StaticTokenRule[];
  return Array.isArray(parsed) ? parsed : parsed.tokens ?? [];
}
