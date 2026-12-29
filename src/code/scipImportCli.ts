import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { loadAppConfig } from "../config.js";
import { DEFAULT_SCIP_VARIANT, ScipIndexStore } from "./scipStore.js";

function parseArg(flag: string): string | undefined {
  const idx = process.argv.indexOf(flag);
  if (idx === -1) return undefined;
  return process.argv[idx + 1];
}

function main(): void {
  const repoId = parseArg("--repo");
  const filePath = parseArg("--file");
  const commitSha = parseArg("--sha") ?? "unknown";
  const branch = parseArg("--branch") ?? "main";
  const variant = parseArg("--variant") ?? DEFAULT_SCIP_VARIANT;

  if (!repoId || !filePath) {
    console.error(
      "Usage: npm run scip:import -- --repo <repo_id> --file <path/to/index.scip> [--branch <branch>] [--variant <qnx|android|tbox>] [--sha <commit>]"
    );
    process.exit(1);
  }

  const config = loadAppConfig();
  const store = new ScipIndexStore(config.scipDir);
  try {
    const absFile = path.resolve(filePath);
    const bytes = fs.readFileSync(absFile);
    const result = store.importScipBuffer(repoId, bytes, commitSha, branch, variant);
    console.log(
      `[scip:import] repo=${result.repoId} branch=${result.branch} variant=${result.variant} symbols=${result.symbolCount} occurrences=${result.occurrenceCount}`
    );
  } finally {
    store.close();
  }
}

main();
