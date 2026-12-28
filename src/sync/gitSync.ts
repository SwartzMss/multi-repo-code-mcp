import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { assertValidRefName } from "../code/gitObjects.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { AppConfig } from "../config.js";
import type { RepoConfig } from "../types.js";

const execFileAsync = promisify(execFile);
const GIT_SYNC_TIMEOUT_MS = 120_000;

export interface SyncResult {
  repo: string;
  status: "cloned" | "updated" | "skipped" | "error";
  message?: string;
}

/**
 * Best-effort queries the GitLab / GitHub REST API to auto-sync the repository's true
 * `visibility` ("private" | "internal" | "public"), eliminating manual visibility config.
 * Never throws; returns `undefined` if offline, unauthorized, or local.
 */
export async function fetchRemoteRepoVisibility(
  repo: Pick<RepoConfig, "id" | "provider" | "providerPath" | "remoteUrl">,
  config: Pick<AppConfig, "gitlabUrl" | "gitlabDeployToken" | "githubApiUrl" | "githubDeployToken">,
  fetchImpl: typeof fetch = fetch
): Promise<"private" | "internal" | "public" | undefined> {
  if (repo.provider === "local" || !repo.remoteUrl) return undefined;
  const repoPath = (repo.providerPath ?? repo.id).replace(/^\/+|\/+$/g, "");
  if (!repoPath) return undefined;

  try {
    if (repo.provider === "gitlab") {
      let origin = config.gitlabUrl.replace(/\/+$/, "");
      if (/^https?:\/\//i.test(repo.remoteUrl)) {
        origin = new URL(repo.remoteUrl).origin;
      }
      const headers: Record<string, string> = { Accept: "application/json" };
      if (config.gitlabDeployToken) {
        headers["PRIVATE-TOKEN"] = config.gitlabDeployToken;
      }
      const res = await fetchImpl(
        `${origin}/api/v4/projects/${encodeURIComponent(repoPath)}`,
        { headers, signal: AbortSignal.timeout(3_000) }
      );
      if (!res.ok) return undefined;
      const data = (await res.json()) as { visibility?: string };
      if (data.visibility === "public" || data.visibility === "internal" || data.visibility === "private") {
        return data.visibility;
      }
      return undefined;
    }

    if (repo.provider === "github") {
      const apiBase = config.githubApiUrl.replace(/\/+$/, "");
      const headers: Record<string, string> = {
        Accept: "application/vnd.github+json",
        "User-Agent": "multi-repo-code-mcp",
      };
      if (config.githubDeployToken) {
        headers.Authorization = `Bearer ${config.githubDeployToken}`;
      }
      const res = await fetchImpl(`${apiBase}/repos/${repoPath}`, {
        headers,
        signal: AbortSignal.timeout(3_000),
      });
      if (!res.ok) return undefined;
      const data = (await res.json()) as { visibility?: string; private?: boolean };
      if (data.visibility === "public" || data.visibility === "internal" || data.visibility === "private") {
        return data.visibility;
      }
      if (typeof data.private === "boolean") {
        return data.private ? "private" : "public";
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

/**
 * Strips any embedded userinfo from an HTTPS remote URL so credentials are never written to `.git/config`.
 */
function stripUrlCredentials(rawUrl: string): string {
  if (!rawUrl.startsWith("https://") && !rawUrl.startsWith("http://")) {
    return rawUrl;
  }
  const parsed = new URL(rawUrl);
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

/**
 * Injects read-only deploy credentials via ephemeral Git environment config
 * (`GIT_CONFIG_COUNT` + `http.extraHeader`) so secrets NEVER touch `.git/config`
 * on disk and never appear in `ps` process arguments.
 */
function buildGitAuthEnv(repo: RepoConfig, config: AppConfig): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!repo.remoteUrl || (!repo.remoteUrl.startsWith("https://") && !repo.remoteUrl.startsWith("http://"))) {
    return env;
  }

  let username = "";
  let password = "";
  if (repo.provider === "gitlab" && config.gitlabDeployToken) {
    username = config.gitlabDeployUser ?? "oauth2";
    password = config.gitlabDeployToken;
  } else if (repo.provider === "github" && config.githubDeployToken) {
    username = "x-access-token";
    password = config.githubDeployToken;
  }

  if (password) {
    const basic = Buffer.from(`${username}:${password}`, "utf8").toString("base64");
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  }
  return env;
}

export async function syncRepository(
  repo: RepoConfig,
  registry: RepoRegistry,
  config: AppConfig
): Promise<SyncResult> {
  if (repo.provider === "local" || !repo.remoteUrl) {
    return { repo: repo.id, status: "skipped", message: "No remoteUrl configured" };
  }

  const absPath = registry.getRepoAbsPath(repo);
  const cleanUrl = stripUrlCredentials(repo.remoteUrl);
  const branch = assertValidRefName(repo.defaultBranch ?? "main");
  const env = buildGitAuthEnv(repo, config);

  try {
    if (!fs.existsSync(path.join(absPath, ".git"))) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      await execFileAsync(
        "git",
        ["clone", "--depth", "50", "--no-single-branch", "--branch", branch, cleanUrl, absPath],
        { env, timeout: GIT_SYNC_TIMEOUT_MS }
      );
      return { repo: repo.id, status: "cloned" };
    }

    await execFileAsync("git", ["-C", absPath, "remote", "set-url", "origin", cleanUrl], {
      env,
      timeout: GIT_SYNC_TIMEOUT_MS,
    });
    await execFileAsync(
      "git",
      ["-C", absPath, "fetch", "--prune", "--depth", "50", "origin", "+refs/heads/*:refs/remotes/origin/*"],
      { env, timeout: GIT_SYNC_TIMEOUT_MS }
    );
    await execFileAsync("git", ["-C", absPath, "checkout", "-B", branch, `origin/${branch}`], {
      env,
      timeout: GIT_SYNC_TIMEOUT_MS,
    });
    return { repo: repo.id, status: "updated" };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = rawMsg
      .replace(/https?:\/\/[^@\s]+@/g, "https://***@")
      .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic ***");
    return { repo: repo.id, status: "error", message: safeMsg };
  }
}

export async function syncAllRepositories(
  registry: RepoRegistry,
  config: AppConfig,
  concurrency = 4
): Promise<SyncResult[]> {
  const repos = registry.getAllConfigs();
  const results: SyncResult[] = [];
  let idx = 0;

  async function worker(): Promise<void> {
    while (idx < repos.length) {
      const current = repos[idx++];
      results.push(await syncRepository(current, registry, config));
    }
  }

  await Promise.all(Array.from({ length: Math.min(concurrency, repos.length || 1) }, worker));
  return results;
}
