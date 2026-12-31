import type { Request, Response } from "express";
import type { AiAgentService } from "../../ai/aiAgentService.js";
import type { AuditLogger } from "../../auth/audit.js";
import type { AuthService } from "../../auth/authService.js";
import type { IpAttemptLimiter } from "../../auth/adminSession.js";
import type { LruCache } from "../../cache/lruCache.js";
import type { BuildDepsStore } from "../../code/buildDepsStore.js";
import type { CallGraphStore } from "../../code/callGraph.js";
import type { RepoRegistry } from "../../code/repoRegistry.js";
import type { ScipIndexStore } from "../../code/scipStore.js";
import { assertSafeRepoId, type AppConfig } from "../../config.js";
import type { EmailNotificationService } from "../../notify/emailService.js";
import { resolveGitLabRepoOrigin } from "../../providers/gitlabProvider.js";
import type { RemoteNodesStore } from "../../remote/remoteNodesStore.js";
import type { RemoteScipRunner } from "../../remote/remoteScipRunner.js";
import type { SearchService } from "../../search/searchService.js";
import type { AiSettingsStore } from "../../storage/aiSettingsStore.js";
import type { EmailSettingsStore } from "../../storage/emailSettingsStore.js";
import type { GitCredentialsStore } from "../../storage/gitCredentialsStore.js";
import type { PlatformsStore } from "../../storage/platformsStore.js";
import type { SystemSettingsStore } from "../../storage/systemSettingsStore.js";
import type { RefreshManager } from "../../sync/refreshManager.js";
import type { MetricsRegistry } from "../metrics.js";
import type { UserRateLimiter } from "../rateLimit.js";

export interface AppDependencies {
  config: AppConfig;
  registry: RepoRegistry;
  authService: AuthService;
  searchService: SearchService;
  audit: AuditLogger;
  scipStore?: ScipIndexStore;
  callGraphStore?: CallGraphStore;
  buildDepsStore?: BuildDepsStore;
  refreshManager?: RefreshManager;
  remoteNodesStore?: RemoteNodesStore;
  remoteScipRunner?: RemoteScipRunner;
  gitCredentialsStore?: GitCredentialsStore;
  platformsStore?: PlatformsStore;
  emailSettingsStore?: EmailSettingsStore;
  emailService?: EmailNotificationService;
  aiSettingsStore?: AiSettingsStore;
  aiAgentService?: AiAgentService;
  systemSettingsStore?: SystemSettingsStore;
  metrics?: MetricsRegistry;
  rateLimiter?: UserRateLimiter;
  contentCache?: LruCache<unknown>;
}

export interface RouteContext {
  deps: AppDependencies;
  metrics: MetricsRegistry;
  rateLimiter: UserRateLimiter;
  loginLimiter: IpAttemptLimiter;
  tokenTestLimiter: IpAttemptLimiter;
  getClientIp(req: Request): string;
  requireAdmin(req: Request, res: Response): boolean;
}

export function extractBearerToken(req: Request): string | undefined {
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

export function resolveEffectiveGitlabUrl(deps: Pick<AppDependencies, "config" | "registry">): string {
  if (deps.config.gitlabUrl !== "https://gitlab.com") return deps.config.gitlabUrl;
  const firstGitlab = deps.registry
    .getAllConfigs()
    .find((r) => r.provider === "gitlab" && r.remoteUrl && /^https?:\/\//i.test(r.remoteUrl));
  return firstGitlab
    ? resolveGitLabRepoOrigin(firstGitlab, deps.config.gitlabUrl)
    : deps.config.gitlabUrl;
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
    if (
      scpMatch &&
      !/^https?$/i.test(scpMatch[1]) &&
      !/^ssh$/i.test(scpMatch[1]) &&
      !/^git$/i.test(scpMatch[1])
    ) {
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
