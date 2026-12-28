import "dotenv/config";
import { loadAppConfig, loadRepoConfigs } from "../config.js";
import { RepoRegistry } from "../code/repoRegistry.js";
import { syncAllRepositories } from "./gitSync.js";

async function main(): Promise<void> {
  const config = loadAppConfig();
  const repos = loadRepoConfigs(config.reposConfigPath);
  const registry = new RepoRegistry(config.reposDir, repos);

  console.log(`Syncing ${repos.length} repositories into ${config.reposDir}...`);
  const results = await syncAllRepositories(registry, config);
  for (const r of results) {
    console.log(`[${r.status.toUpperCase()}] ${r.repo}${r.message ? ` - ${r.message}` : ""}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
