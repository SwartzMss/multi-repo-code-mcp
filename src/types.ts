export type GitProviderType = "gitlab" | "github" | "local";

export interface RepoConfig {
  /** Canonical repo ID shared with Wiki layer, e.g. "trade/order-service" */
  id: string;
  /** Source Git platform */
  provider: GitProviderType;
  /** Provider-specific full path if different from id (e.g. GitLab path_with_namespace or GitHub owner/repo) */
  providerPath?: string;
  /** Git clone URL (HTTPS or SSH) */
  remoteUrl?: string;
  /** Default branch to track (defaults to "main") */
  defaultBranch?: string;
  /** Additional branches or glob patterns to track & index (e.g. ["main", "develop", "release/*"]) */
  trackedBranches?: string[];
  /** Primary languages for hints (e.g. ["java"], ["cpp"]) */
  languages?: string[];
  /** Optional local directory override (defaults to <reposDir>/<id>) */
  localPath?: string;
  /** Brief description for list_repos */
  description?: string;
  /** Optional visibility override for internal/public repos */
  visibility?: "private" | "internal" | "public";
  /** Optional link back to Wiki layer */
  wikiUrl?: string;
  /** Whether scheduled refresh is enabled for this repo (default true) */
  enabled?: boolean;
}

export interface RepoMetadata extends RepoConfig {
  absPath: string;
  headSha: string;
  exists: boolean;
}

export interface GitBranchInfo {
  name: string;
  sha: string;
  date: string;
  subject: string;
  isDefault: boolean;
  isRemoteOnly?: boolean;
}

export interface BranchKnowledgeSummary {
  branch: string;
  headSha: string;
  lastCommitDate?: string;
  lastCommitSubject?: string;
  fileCount: number;
  symbolCount: number;
  callEdgeCount: number;
  indexedAt: string;
  status: "ready" | "error";
  error?: string;
}

export type RefreshJobState =
  | "queued"
  | "syncing_git"
  | "indexing_branches"
  | "completed"
  | "failed";

export interface RefreshJobProgress {
  jobId: string;
  repoId: string;
  trigger: "manual" | "scheduled" | "webhook" | "onboard";
  force: boolean;
  state: RefreshJobState;
  currentStep: string;
  currentBranch?: string;
  completedBranches: number;
  totalBranches: number;
  updatedBranches?: number;
  skippedBranches?: number;
  noChanges?: boolean;
  processedFiles: number;
  totalFiles: number;
  percent: number;
  startedAt: string;
  finishedAt?: string;
  error?: string;
  logs: string[];
}

export interface AuthContext {
  userId: string;
  username?: string;
  provider: "gitlab" | "github" | "static";
  /** Authorized canonical repo IDs for this user */
  allowedRepos: Set<string>;
}

export interface SearchHit {
  repo: string;
  branch?: string;
  commitSha: string;
  path: string;
  line: number;
  column?: number;
  preview: string;
  citation: string;
}

export interface SymbolEntry {
  name: string;
  kind:
    | "package"
    | "namespace"
    | "class"
    | "interface"
    | "enum"
    | "struct"
    | "method"
    | "function"
    | "macro";
  line: number;
  signature: string;
  container?: string;
}

export interface CallGraphNode {
  id: string;
  name: string;
  qualifiedName: string;
  kind: SymbolEntry["kind"];
  path: string;
  line: number;
  container?: string;
  signature: string;
  dependencies: string[];
}

export interface CallGraphEdge {
  callerId: string;
  callerName: string;
  callerPath: string;
  callerLine: number;
  calleeName: string;
  calleeId?: string;
  calleePath?: string;
  calleeLine?: number;
  callLine: number;
  kind: "call" | "type_ref";
}

export interface AuditEntry {
  ts: string;
  userId: string;
  provider: string;
  tool: string;
  repos: string[];
  allowed: boolean;
  durationMs: number;
  resultCount?: number;
  detail?: Record<string, unknown>;
}
