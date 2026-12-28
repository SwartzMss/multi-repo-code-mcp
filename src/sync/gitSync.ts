import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import type { AppConfig } from "../config.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { RepoConfig } from "../types.js";

const execFileAsync = promisify(execFile);

export interface SyncResult {
  repo: string;
  status: "cloned" | "updated" | "skipped" | "error";
  message?: string;
}

/**
 * Injects read-only deploy credentials into HTTPS clone URLs for server-side indexing.
 * Credentials are passed only to git subprocesses and never logged.
 */
function buildAuthenticatedUrl(repo: RepoConfig, config: AppConfig): string | undefined {
  if (!repo.remoteUrl) return undefined;
  if (!repo.remoteUrl.startsWith("https://") && !repo.remoteUrl.startsWith("http://")) {
    return repo.remoteUrl; // SSH URL
  }

  const parsed = new URL(repo.remoteUrl);
  if (repo.provider === "gitlab" && config.gitlabDeployToken) {
    parsed.username = config.gitlabDeployUser ?? "oauth2";
    parsed.password = config.gitlabDeployToken;
  } else if (repo.provider === "github" && config.githubDeployToken) {
    parsed.username = "x-access-token";
    parsed.password = config.githubDeployToken;
  }
  return parsed.toString();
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
  const authUrl = buildAuthenticatedUrl(repo, config);
  if (!authUrl) {
    return { repo: repo.id, status: "skipped" };
  }

  const branch = repo.defaultBranch ?? "main";
  const env = { ...process.env, GIT_TERMINAL_PROMPT: "0" };

  try {
    if (!fs.existsSync(path.join(absPath, ".git"))) {
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      // Clone with multi-branch refspec so tracked branches (main/develop/release/*) are available
      await execFileAsync(
        "git",
        ["clone", "--depth", "50", "--no-single-branch", "--branch", branch, authUrl, absPath],
        { env }
      );
      return { repo: repo.id, status: "cloned" };
    }

    await execFileAsync("git", ["-C", absPath, "remote", "set-url", "origin", authUrl], { env });
    // Fetch all remote branches (pruning deleted ones) so multi-branch indexing stays up-to-date
    await execFileAsync(
      "git",
      ["-C", absPath, "fetch", "--prune", "--depth", "50", "origin", "+refs/heads/*:refs/remotes/origin/*"],
      { env }
    );
    await execFileAsync("git", ["-C", absPath, "checkout", "-B", branch, `origin/${branch}`], { env });
    return { repo: repo.id, status: "updated" };
  } catch (err: unknown) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    // Redact any embedded credentials before surfacing error
    const safeMsg = rawMsg.replace(/https?:\/\/[^@\s]+@/g, "https://***@");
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
