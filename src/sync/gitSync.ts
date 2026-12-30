import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";
import { assertValidRefName } from "../code/gitObjects.js";
import type { RepoRegistry } from "../code/repoRegistry.js";
import type { AppConfig } from "../config.js";
import type { GitCredentialsStore, ResolvedGitCandidate } from "../storage/gitCredentialsStore.js";
import type { RepoConfig } from "../types.js";

const execFileAsync = promisify(execFile);
const GIT_SYNC_TIMEOUT_MS = 120_000;

export interface SyncResult {
  repo: string;
  status: "cloned" | "updated" | "skipped" | "error";
  message?: string;
  detectedDefaultBranch?: string;
}

export interface RemoteBranchDetectionResult {
  defaultBranch: string;
  branches: string[];
  matchedCredentialId?: string;
  matchedCredentialName?: string;
}

/**
 * Parses `git ls-remote --symref --heads` stdout into `{ defaultBranch, branches }`.
 */
export function parseLsRemoteOutput(stdout: string): RemoteBranchDetectionResult {
  let symrefDefault = "";
  const branchSet = new Set<string>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const symMatch = /^ref:\s+refs\/heads\/([^\s]+)\s+HEAD$/.exec(line);
    if (symMatch) {
      symrefDefault = symMatch[1];
      branchSet.add(symrefDefault);
      continue;
    }
    const headMatch = /^[0-9a-fA-F]{7,64}\s+refs\/heads\/(.+)$/.exec(line);
    if (headMatch) {
      branchSet.add(headMatch[1].trim());
    }
  }

  const all = [...branchSet];
  const defaultBranch =
    symrefDefault ||
    (all.includes("main") ? "main" : all.includes("master") ? "master" : all[0] ?? "main");

  // Sort default branch first, then develop / release/*, then alphabetical
  const branches = all.sort((a, b) => {
    if (a === defaultBranch) return -1;
    if (b === defaultBranch) return 1;
    const rank = (name: string) =>
      name === "develop" || name === "dev" ? 1 : name.startsWith("release/") ? 2 : 3;
    const ra = rank(a);
    const rb = rank(b);
    if (ra !== rb) return ra - rb;
    return a.localeCompare(b);
  });

  return { defaultBranch, branches };
}

/**
 * Validates that a user-supplied Git remote URL uses an allowed network protocol
 * (blocks `file://`, local filesystem paths, and `-` option injection).
 */
export function assertSafeRemoteUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.startsWith("-")) {
    throw new Error("无效的 Git Remote URL");
  }
  if (/^file:/i.test(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("/")) {
    throw new Error("不允许使用本地文件协议或本地路径检测远端分支");
  }
  const isHttp = /^https?:\/\/.+/i.test(trimmed);
  const isSsh = /^(ssh|git):\/\/.+/i.test(trimmed);
  const isScp = /^[A-Za-z0-9._-]+@[A-Za-z0-9.-]+:[^\s]+$/.test(trimmed);
  if (!isHttp && !isSsh && !isScp) {
    throw new Error("仅支持 http(s)://、ssh://、git:// 或 git@host:path 格式的 Git Remote URL");
  }
  return trimmed;
}

function buildAuthEnvForCandidate(
  cleanUrl: string,
  candidate?: ResolvedGitCandidate
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0" };
  if (!cleanUrl.startsWith("https://") && !cleanUrl.startsWith("http://")) {
    return env;
  }
  if (candidate?.token) {
    const basic = Buffer.from(`${candidate.username || "oauth2"}:${candidate.token}`, "utf8").toString(
      "base64"
    );
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = "http.extraHeader";
    env.GIT_CONFIG_VALUE_0 = `Authorization: Basic ${basic}`;
  }
  return env;
}

function getOrderedCandidates(
  repo: Pick<RepoConfig, "id" | "provider" | "remoteUrl">,
  config: Pick<AppConfig, "gitlabDeployToken" | "gitlabDeployUser" | "githubDeployToken">,
  credentialsStore?: GitCredentialsStore
): ResolvedGitCandidate[] {
  const envFallback = {
    gitlabDeployToken: config.gitlabDeployToken,
    gitlabDeployUser: config.gitlabDeployUser,
    githubDeployToken: config.githubDeployToken,
  };
  if (credentialsStore) {
    return credentialsStore.getCandidatesForRepo({
      repoId: repo.id !== "probe" ? repo.id : undefined,
      provider: repo.provider,
      remoteUrl: repo.remoteUrl,
      envFallback,
    });
  }
  const out: ResolvedGitCandidate[] = [];
  if (repo.provider === "gitlab" && config.gitlabDeployToken) {
    out.push({
      id: "__env__",
      name: ".env GITLAB_DEPLOY_TOKEN",
      username: config.gitlabDeployUser ?? "oauth2",
      token: config.gitlabDeployToken,
      fromPool: false,
    });
  } else if (repo.provider === "github" && config.githubDeployToken) {
    out.push({
      id: "__env__",
      name: ".env GITHUB_DEPLOY_TOKEN",
      username: "x-access-token",
      token: config.githubDeployToken,
      fromPool: false,
    });
  }
  out.push({ id: "__anonymous__", name: "免密 / 本机凭据", username: "", token: "", fromPool: false });
  return out;
}

function isNetworkUnreachableGitError(msg: string): boolean {
  const lower = msg.toLowerCase();
  return (
    lower.includes("could not resolve host") ||
    lower.includes("connection refused") ||
    lower.includes("failed to connect") ||
    lower.includes("operation timed out") ||
    lower.includes("etimedout") ||
    lower.includes("econnrefused")
  );
}

async function lsRemoteWithAutoAuth(
  cleanUrl: string,
  candidates: ResolvedGitCandidate[],
  timeoutMs: number
): Promise<{ stdout: string; candidate: ResolvedGitCandidate; env: NodeJS.ProcessEnv }> {
  const isHttp = cleanUrl.startsWith("https://") || cleanUrl.startsWith("http://");
  const list = isHttp && candidates.length > 0 ? candidates : [candidates[candidates.length - 1]];

  let lastErr: unknown;
  let triedCount = 0;

  for (const candidate of list) {
    triedCount += 1;
    const env = buildAuthEnvForCandidate(cleanUrl, candidate);
    try {
      const { stdout } = await execFileAsync(
        "git",
        ["ls-remote", "--symref", "--heads", "--", cleanUrl],
        { env, timeout: timeoutMs, maxBuffer: 4 * 1024 * 1024 }
      );
      return { stdout, candidate, env };
    } catch (err: unknown) {
      lastErr = err;
      const rawMsg = err instanceof Error ? err.message : String(err);
      if (isNetworkUnreachableGitError(rawMsg)) {
        break;
      }
    }
  }

  const rawMsg = lastErr instanceof Error ? lastErr.message : String(lastErr ?? "unknown error");
  const safeMsg = rawMsg
    .replace(/https?:\/\/[^@\s]+@/g, "https://***@")
    .replace(/Basic\s+[A-Za-z0-9+/=]+/gi, "Basic ***");
  const poolHint =
    isHttp && triedCount > 1
      ? `（已自动校验 ${triedCount} 组凭据均无权限，请在「Git 凭据池」添加有权限的只读 PAT）`
      : "";
  throw new Error(`${safeMsg}${poolHint}`);
}

/**
 * Queries remote Git branches & default HEAD branch via `git ls-remote --symref --heads`
 * without cloning the repository and without writing credentials to disk.
 * Automatically probes all matching Personal Access Tokens in the Git credential pool.
 */
export async function detectRemoteBranches(
  remoteUrl: string,
  provider: "gitlab" | "github" | "local",
  config: AppConfig,
  timeoutMs = 12_000,
  credentialsStore?: GitCredentialsStore,
  repoIdHint?: string
): Promise<RemoteBranchDetectionResult> {
  const safeUrl = assertSafeRemoteUrl(remoteUrl);
  const cleanUrl = stripUrlCredentials(safeUrl);
  const candidates = getOrderedCandidates(
    { id: repoIdHint || "probe", provider, remoteUrl: cleanUrl },
    config,
    credentialsStore
  );

  try {
    const { stdout, candidate } = await lsRemoteWithAutoAuth(cleanUrl, candidates, timeoutMs);
    if (repoIdHint && candidate.fromPool) {
      credentialsStore?.recordRepoMatch(repoIdHint, candidate.id);
    }
    const parsed = parseLsRemoteOutput(stdout);
    return {
      ...parsed,
      matchedCredentialId: candidate.fromPool ? candidate.id : undefined,
      matchedCredentialName: candidate.fromPool ? candidate.name : undefined,
    };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`检测远端分支失败: ${msg}`);
  }
}

/**
 * Best-effort queries the GitLab / GitHub REST API to auto-sync the repository's true
 * `visibility` ("private" | "internal" | "public"), eliminating manual visibility config.
 * Never throws; returns `undefined` if offline, unauthorized, or local.
 */
export async function fetchRemoteRepoVisibility(
  repo: Pick<RepoConfig, "id" | "provider" | "providerPath" | "remoteUrl">,
  config: Pick<AppConfig, "gitlabUrl" | "gitlabDeployToken" | "gitlabDeployUser" | "githubApiUrl" | "githubDeployToken">,
  fetchImpl: typeof fetch = fetch,
  credentialsStore?: GitCredentialsStore
): Promise<"private" | "internal" | "public" | undefined> {
  if (repo.provider === "local" || !repo.remoteUrl) return undefined;
  const repoPath = (repo.providerPath ?? repo.id).replace(/^\/+|\/+$/g, "");
  if (!repoPath) return undefined;

  const candidates = getOrderedCandidates(repo, config, credentialsStore);

  for (const cand of candidates) {
    try {
      if (repo.provider === "gitlab") {
        let origin = config.gitlabUrl.replace(/\/+$/, "");
        if (/^https?:\/\//i.test(repo.remoteUrl)) {
          origin = new URL(repo.remoteUrl).origin;
        }
        const headers: Record<string, string> = { Accept: "application/json" };
        if (cand.token) {
          headers["PRIVATE-TOKEN"] = cand.token;
        }
        const res = await fetchImpl(
          `${origin}/api/v4/projects/${encodeURIComponent(repoPath)}`,
          { headers, signal: AbortSignal.timeout(3_000) }
        );
        if (!res.ok) continue;
        const data = (await res.json()) as { visibility?: string };
        if (cand.fromPool) credentialsStore?.recordRepoMatch(repo.id, cand.id);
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
        if (cand.token) {
          headers.Authorization = `Bearer ${cand.token}`;
        }
        const res = await fetchImpl(`${apiBase}/repos/${repoPath}`, {
          headers,
          signal: AbortSignal.timeout(3_000),
        });
        if (!res.ok) continue;
        const data = (await res.json()) as { visibility?: string; private?: boolean };
        if (cand.fromPool) credentialsStore?.recordRepoMatch(repo.id, cand.id);
        if (data.visibility === "public" || data.visibility === "internal" || data.visibility === "private") {
          return data.visibility;
        }
        if (typeof data.private === "boolean") {
          return data.private ? "private" : "public";
        }
      }
    } catch {
      continue;
    }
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

async function detectClonedHeadBranch(absPath: string): Promise<string | undefined> {
  try {
    const { stdout } = await execFileAsync("git", ["-C", absPath, "symbolic-ref", "--short", "HEAD"], {
      timeout: 5_000,
    });
    const name = stdout.trim();
    if (name && name !== "HEAD") return name;
  } catch {
    // ignore
  }
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", absPath, "symbolic-ref", "--short", "refs/remotes/origin/HEAD"],
      { timeout: 5_000 }
    );
    const name = stdout.trim().replace(/^origin\//, "");
    if (name) return name;
  } catch {
    // ignore
  }
  return undefined;
}

/**
 * Filters remote branch names against user-selected `trackedBranches` patterns (supports `*` wildcards).
 * Strictly respects user selection: untracked branches are never fetched.
 */
export function matchTrackedBranchNames(
  remoteBranches: string[],
  fallbackBranch: string,
  trackedPatterns?: string[]
): string[] {
  if (remoteBranches.length === 0) return [];
  const cleaned = (trackedPatterns ?? []).map((p) => p.trim()).filter(Boolean);
  const patterns = cleaned.length > 0 ? [...new Set(cleaned)] : [fallbackBranch];

  const regexes = patterns.map((pat) => {
    const escaped = pat
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*");
    return new RegExp(`^${escaped}$`);
  });

  const matched = remoteBranches.filter((b) => regexes.some((re) => re.test(b)));
  if (matched.length === 0) {
    if (remoteBranches.includes(fallbackBranch)) return [fallbackBranch];
    return [remoteBranches[0]];
  }
  return matched;
}

async function pruneUntrackedOriginRefs(absPath: string, keepBranches: Set<string>): Promise<void> {
  try {
    const { stdout } = await execFileAsync(
      "git",
      ["-C", absPath, "for-each-ref", "--format=%(refname)", "refs/remotes/origin"],
      { timeout: 10_000 }
    );
    for (const rawRef of stdout.split(/\r?\n/)) {
      const ref = rawRef.trim();
      if (!ref || ref === "refs/remotes/origin/HEAD") continue;
      if (!ref.startsWith("refs/remotes/origin/")) continue;
      const name = ref.slice("refs/remotes/origin/".length);
      if (!keepBranches.has(name)) {
        await execFileAsync("git", ["-C", absPath, "update-ref", "-d", ref], { timeout: 5_000 }).catch(
          () => {}
        );
      }
    }
  } catch {
    // non-fatal cleanup
  }
}

export async function syncRepository(
  repo: RepoConfig,
  registry: RepoRegistry,
  config: AppConfig,
  credentialsStore?: GitCredentialsStore
): Promise<SyncResult> {
  if (repo.provider === "local" || !repo.remoteUrl) {
    return { repo: repo.id, status: "skipped", message: "No remoteUrl configured" };
  }

  const absPath = registry.getRepoAbsPath(repo);
  const cleanUrl = stripUrlCredentials(repo.remoteUrl);
  const requestedBranch = repo.defaultBranch ? assertValidRefName(repo.defaultBranch) : undefined;
  const candidates = getOrderedCandidates(repo, config, credentialsStore);
  const depth = String(Math.max(1, config.gitFetchDepth ?? 1));
  const isFreshClone = !fs.existsSync(path.join(absPath, ".git"));

  try {
    // Probe remote heads once with automatic multi-PAT discovery (cached winner tried first)
    const { stdout: lsOut, candidate: matchedCand, env } = await lsRemoteWithAutoAuth(
      cleanUrl,
      candidates,
      GIT_SYNC_TIMEOUT_MS
    );
    if (matchedCand.fromPool) {
      credentialsStore?.recordRepoMatch(repo.id, matchedCand.id);
    }
    const probed = parseLsRemoteOutput(lsOut);
    const detectedDefault = probed.defaultBranch || requestedBranch || "main";
    const targetBranches = matchTrackedBranchNames(
      probed.branches,
      requestedBranch ?? detectedDefault,
      repo.trackedBranches
    ).map((b) => assertValidRefName(b));

    if (targetBranches.length === 0) {
      return {
        repo: repo.id,
        status: "error",
        message: "远端仓库没有任何可拉取的分支",
      };
    }

    const refspecs = targetBranches.map((b) => `+refs/heads/${b}:refs/remotes/origin/${b}`);
    const checkoutBranch =
      (requestedBranch && targetBranches.includes(requestedBranch) ? requestedBranch : undefined) ??
      (targetBranches.includes(detectedDefault) ? detectedDefault : targetBranches[0]);

    if (isFreshClone) {
      fs.mkdirSync(absPath, { recursive: true });
      try {
        await execFileAsync("git", ["-C", absPath, "init"], { env, timeout: 15_000 });
        await execFileAsync("git", ["-C", absPath, "remote", "add", "origin", cleanUrl], {
          env,
          timeout: 10_000,
        });
        await execFileAsync(
          "git",
          ["-C", absPath, "fetch", "--no-tags", "--depth", depth, "--", "origin", ...refspecs],
          { env, timeout: GIT_SYNC_TIMEOUT_MS }
        );
        await execFileAsync(
          "git",
          ["-C", absPath, "checkout", "-B", checkoutBranch, `refs/remotes/origin/${checkoutBranch}`],
          { env, timeout: GIT_SYNC_TIMEOUT_MS }
        );
        if (targetBranches.includes(detectedDefault)) {
          await execFileAsync(
            "git",
            ["-C", absPath, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${detectedDefault}`],
            { env, timeout: 5_000 }
          ).catch(() => {});
        }
      } catch (cloneErr) {
        // Remove incomplete repository directory on failed initial clone
        fs.rmSync(absPath, { recursive: true, force: true });
        throw cloneErr;
      }
      const detectedDefaultBranch = detectedDefault || (await detectClonedHeadBranch(absPath));
      return { repo: repo.id, status: "cloned", detectedDefaultBranch };
    }

    await execFileAsync("git", ["-C", absPath, "remote", "set-url", "origin", cleanUrl], {
      env,
      timeout: 10_000,
    });
    await execFileAsync(
      "git",
      ["-C", absPath, "fetch", "--no-tags", "--depth", depth, "--", "origin", ...refspecs],
      { env, timeout: GIT_SYNC_TIMEOUT_MS }
    );
    await pruneUntrackedOriginRefs(absPath, new Set(targetBranches));

    try {
      await execFileAsync(
        "git",
        ["-C", absPath, "checkout", "-B", checkoutBranch, `refs/remotes/origin/${checkoutBranch}`],
        { env, timeout: GIT_SYNC_TIMEOUT_MS }
      );
    } catch {
      // Keep existing working tree if checkout is busy; gitObjects reads directly from refs/remotes/origin/*
    }

    if (targetBranches.includes(detectedDefault)) {
      await execFileAsync(
        "git",
        ["-C", absPath, "symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${detectedDefault}`],
        { env, timeout: 5_000 }
      ).catch(() => {});
    }

    const detectedDefaultBranch = detectedDefault || (await detectClonedHeadBranch(absPath));
    return { repo: repo.id, status: "updated", detectedDefaultBranch };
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
