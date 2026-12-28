import fs from "node:fs";
import path from "node:path";
import type { RepoConfig } from "../types.js";

export interface DiscoverOptions {
  gitlabUrl?: string;
  gitlabToken?: string;
  gitlabGroups?: string[];
  githubApiUrl?: string;
  githubToken?: string;
  githubOrgs?: string[];
  includeArchived?: boolean;
  fetchImpl?: typeof fetch;
}

interface GitLabGroupProject {
  path_with_namespace: string;
  http_url_to_repo: string;
  default_branch?: string;
  visibility?: "private" | "internal" | "public";
  description?: string | null;
  archived?: boolean;
  topics?: string[];
}

interface GitHubOrgRepo {
  full_name: string;
  clone_url: string;
  default_branch?: string;
  private?: boolean;
  description?: string | null;
  archived?: boolean;
  language?: string | null;
  topics?: string[];
}

export async function discoverGitLabGroupRepos(
  baseUrl: string,
  token: string,
  groups: string[],
  includeArchived = false,
  fetchImpl: typeof fetch = fetch
): Promise<RepoConfig[]> {
  const cleanBase = baseUrl.replace(/\/+$/, "");
  const results = new Map<string, RepoConfig>();

  for (const group of groups) {
    const encodedGroup = encodeURIComponent(group.trim());
    if (!encodedGroup) continue;

    let page = 1;
    while (page <= 20) {
      const archivedParam = includeArchived ? "" : "&archived=false";
      const url = `${cleanBase}/api/v4/groups/${encodedGroup}/projects?include_subgroups=true&per_page=100&page=${page}${archivedParam}`;
      const res = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/json",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`GitLab group discovery failed for "${group}" (${res.status})`);
      }

      const items = (await res.json()) as GitLabGroupProject[];
      for (const proj of items) {
        if (!includeArchived && proj.archived) continue;
        const id = proj.path_with_namespace.replace(/^\/+|\/+$/g, "");
        results.set(id, {
          id,
          provider: "gitlab",
          providerPath: id,
          remoteUrl: proj.http_url_to_repo,
          defaultBranch: proj.default_branch || "main",
          visibility: proj.visibility ?? "private",
          description: proj.description?.trim() || "",
          languages: inferLanguagesFromTopics(proj.topics),
        });
      }

      const nextPage = res.headers.get("x-next-page");
      if (!nextPage || items.length < 100) break;
      page = Number(nextPage);
    }
  }

  return [...results.values()];
}

export async function discoverGitHubOrgRepos(
  apiUrl: string,
  token: string,
  orgs: string[],
  includeArchived = false,
  fetchImpl: typeof fetch = fetch
): Promise<RepoConfig[]> {
  const cleanApi = apiUrl.replace(/\/+$/, "");
  const results = new Map<string, RepoConfig>();

  for (const org of orgs) {
    const cleanOrg = encodeURIComponent(org.trim());
    if (!cleanOrg) continue;

    let page = 1;
    while (page <= 20) {
      const url = `${cleanApi}/orgs/${cleanOrg}/repos?type=all&per_page=100&page=${page}`;
      const res = await fetchImpl(url, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "multi-repo-code-mcp",
        },
        signal: AbortSignal.timeout(15_000),
      });
      if (!res.ok) {
        throw new Error(`GitHub org discovery failed for "${org}" (${res.status})`);
      }

      const items = (await res.json()) as GitHubOrgRepo[];
      for (const repo of items) {
        if (!includeArchived && repo.archived) continue;
        const id = repo.full_name.replace(/^\/+|\/+$/g, "");
        const langs = new Set<string>(inferLanguagesFromTopics(repo.topics));
        if (repo.language) langs.add(normalizeLanguage(repo.language));
        results.set(id, {
          id,
          provider: "github",
          providerPath: id,
          remoteUrl: repo.clone_url,
          defaultBranch: repo.default_branch || "main",
          visibility: repo.private ? "private" : "public",
          description: repo.description?.trim() || "",
          languages: [...langs],
        });
      }

      if (items.length < 100) break;
      page += 1;
    }
  }

  return [...results.values()];
}

/**
 * Merges newly discovered repos into an existing registry while preserving
 * manual annotations (wikiUrl, localPath, custom description/languages).
 */
export function mergeRepoConfigs(
  existing: RepoConfig[],
  discovered: RepoConfig[],
  pruneMissing = false
): RepoConfig[] {
  const existingMap = new Map(existing.map((r) => [r.id, r]));
  const discoveredMap = new Map(discovered.map((r) => [r.id, r]));
  const merged = new Map<string, RepoConfig>();

  if (!pruneMissing) {
    for (const repo of existing) {
      merged.set(repo.id, repo);
    }
  }

  for (const [id, fresh] of discoveredMap.entries()) {
    const prev = existingMap.get(id);
    if (!prev) {
      merged.set(id, fresh);
    } else {
      merged.set(id, {
        ...fresh,
        // Preserve manual enrichments, tracked branches, and enabled flag
        wikiUrl: prev.wikiUrl ?? fresh.wikiUrl,
        localPath: prev.localPath ?? fresh.localPath,
        trackedBranches:
          prev.trackedBranches && prev.trackedBranches.length > 0
            ? [...new Set([fresh.defaultBranch ?? prev.defaultBranch ?? "main", ...prev.trackedBranches])]
            : [fresh.defaultBranch ?? "main"],
        enabled: prev.enabled ?? true,
        description: prev.description || fresh.description,
        languages:
          prev.languages && prev.languages.length > 0
            ? [...new Set([...prev.languages, ...(fresh.languages ?? [])])]
            : fresh.languages,
      });
    }
  }

  return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
}

export async function runDiscovery(options: DiscoverOptions): Promise<RepoConfig[]> {
  const all: RepoConfig[] = [];

  if (options.gitlabUrl && options.gitlabToken && options.gitlabGroups?.length) {
    all.push(
      ...(await discoverGitLabGroupRepos(
        options.gitlabUrl,
        options.gitlabToken,
        options.gitlabGroups,
        options.includeArchived ?? false,
        options.fetchImpl
      ))
    );
  }

  if (options.githubApiUrl && options.githubToken && options.githubOrgs?.length) {
    all.push(
      ...(await discoverGitHubOrgRepos(
        options.githubApiUrl,
        options.githubToken,
        options.githubOrgs,
        options.includeArchived ?? false,
        options.fetchImpl
      ))
    );
  }

  return all;
}

export function writeReposConfigAtomic(configPath: string, repos: RepoConfig[]): void {
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  const tmpPath = `${configPath}.tmp`;
  fs.writeFileSync(tmpPath, `${JSON.stringify({ repos }, null, 2)}\n`, "utf8");
  fs.renameSync(tmpPath, configPath);
}

function normalizeLanguage(lang: string): string {
  const lower = lang.trim().toLowerCase();
  if (lower === "c++") return "cpp";
  if (lower === "protocol buffer" || lower === "protobuf") return "proto";
  return lower;
}

function inferLanguagesFromTopics(topics?: string[]): string[] {
  if (!topics || topics.length === 0) return [];
  const known = new Set(["java", "cpp", "c++", "c", "proto", "protobuf", "go", "typescript", "python", "rust"]);
  const out = new Set<string>();
  for (const t of topics) {
    const lower = t.toLowerCase();
    if (known.has(lower)) out.add(normalizeLanguage(lower));
  }
  return [...out];
}
