import "dotenv/config";
import { loadAppConfig, loadRepoConfigs } from "../config.js";
import { mergeRepoConfigs, runDiscovery, writeReposConfigAtomic } from "./discover.js";

async function main(): Promise<void> {
  const config = loadAppConfig();
  const gitlabGroups = (process.env.GITLAB_GROUPS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const githubOrgs = (process.env.GITHUB_ORGS ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const prune = process.argv.includes("--prune");

  if (gitlabGroups.length === 0 && githubOrgs.length === 0) {
    console.error("Set GITLAB_GROUPS and/or GITHUB_ORGS in .env before running discovery.");
    process.exit(1);
  }

  const discovered = await runDiscovery({
    gitlabUrl: config.gitlabUrl,
    gitlabToken: process.env.GITLAB_DISCOVERY_TOKEN || config.gitlabDeployToken,
    gitlabGroups,
    githubApiUrl: config.githubApiUrl,
    githubToken: process.env.GITHUB_DISCOVERY_TOKEN || config.githubDeployToken,
    githubOrgs,
  });

  const existing = loadRepoConfigs(config.reposConfigPath);
  const merged = mergeRepoConfigs(existing, discovered, prune);
  writeReposConfigAtomic(config.reposConfigPath, merged);

  console.log(
    `[discover] discovered=${discovered.length}, total=${merged.length} written to ${config.reposConfigPath}`
  );
}

main().catch((err) => {
  console.error("[discover] failed:", err);
  process.exit(1);
});
