import { parentPort, workerData } from "node:worker_threads";
import { CallGraphStore } from "../code/callGraph.js";
import type { BranchKnowledgeSummary, GitBranchInfo } from "../types.js";

export interface RefreshWorkerInput {
  dbPath: string;
  repoId: string;
  repoRoot: string;
  branches: GitBranchInfo[];
  force: boolean;
}

export type RefreshWorkerMessage =
  | {
      type: "branch_start";
      idx: number;
      totalBranches: number;
      branch: GitBranchInfo;
    }
  | {
      type: "progress";
      idx: number;
      totalBranches: number;
      branch: GitBranchInfo;
      processed: number;
      total: number;
    }
  | {
      type: "branch_done";
      idx: number;
      totalBranches: number;
      branch: GitBranchInfo;
      skipped: boolean;
      summary: BranchKnowledgeSummary;
    }
  | {
      type: "done";
    }
  | {
      type: "error";
      message: string;
    };

async function run(): Promise<void> {
  if (!parentPort) {
    throw new Error("refreshWorker must be executed inside a worker_threads Worker");
  }
  const input = workerData as RefreshWorkerInput;
  const store = new CallGraphStore(input.dbPath);

  try {
    const totalBranches = input.branches.length;
    for (let idx = 0; idx < totalBranches; idx++) {
      const br = input.branches[idx];
      parentPort.postMessage({
        type: "branch_start",
        idx,
        totalBranches,
        branch: br,
      } satisfies RefreshWorkerMessage);

      const res = await store.indexBranchAsync(input.repoId, input.repoRoot, br, {
        force: input.force,
        onProgress: (processed, total) => {
          parentPort?.postMessage({
            type: "progress",
            idx,
            totalBranches,
            branch: br,
            processed,
            total,
          } satisfies RefreshWorkerMessage);
        },
      });

      parentPort.postMessage({
        type: "branch_done",
        idx,
        totalBranches,
        branch: br,
        skipped: res.skipped,
        summary: res.summary,
      } satisfies RefreshWorkerMessage);
    }

    parentPort.postMessage({ type: "done" } satisfies RefreshWorkerMessage);
  } catch (err) {
    parentPort.postMessage({
      type: "error",
      message: err instanceof Error ? err.message : String(err),
    } satisfies RefreshWorkerMessage);
  } finally {
    store.close();
  }
}

void run();
