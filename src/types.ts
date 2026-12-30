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
  trigger: "manual" | "scheduled" | "onboard";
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

export interface RemoteBuildNode {
  id: string;
  name: string;
  platform: string; // e.g. "qnx", "android", "tbox", "linux"
  host: string;
  port: number;
  username: string;
  authType: "key" | "password";
  /** Local SSH private key file path on MCP server (e.g. ~/.ssh/id_ed25519) */
  privateKeyPath?: string;
  /** AES-256-GCM encrypted password or private key PEM (never returned via API) */
  encryptedSecret?: string;
  /** Optional AES-256-GCM encrypted key passphrase */
  encryptedPassphrase?: string;
  /** Path to scip-clang binary on the remote Linux build machine */
  scipClangPath: string;
  /** Node.js binary on the remote machine (default: "node") */
  nodePath?: string;
  /** Remote temporary working directory (default: "/tmp/code-mcp-scip") */
  workDir?: string;
  /** Optional default QNX_TARGET / sysroot on this build machine */
  defaultSysroot?: string;
  /** Optional default target triple (e.g. "aarch64-unknown-nto-8.0.0") */
  defaultTarget?: string;
  /** Optional shared shell environment setup command run before build commands (e.g. "source /opt/qnx800/qnxsdp-env.sh") */
  envSetupCmd?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteBuildNodePublic {
  id: string;
  name: string;
  platform: string;
  host: string;
  port: number;
  username: string;
  authType: "key" | "password";
  privateKeyPath?: string;
  hasSecret: boolean;
  hasPassphrase: boolean;
  scipClangPath: string;
  nodePath: string;
  workDir: string;
  defaultSysroot?: string;
  defaultTarget?: string;
  envSetupCmd?: string;
  description?: string;
  createdAt: string;
  updatedAt: string;
}

export type L1SyncMode = "manual" | "daily" | "interval";

export interface SystemSettings {
  l1SyncMode: L1SyncMode;
  /** For "interval" mode: minutes between runs (1..1440) */
  l1IntervalMinutes: number;
  /** For "daily" mode: local 24h "HH:MM" trigger time (e.g. "02:30") */
  l1DailyTime: string;
  /** Shallow Git fetch depth for tracked branches (1..500) */
  gitFetchDepth: number;
  /** Auto-trigger local repo Git sync + L1 refresh immediately after a remote SCIP L2 import */
  scipAutoRefreshLocalRepo: boolean;
  updatedAt: string;
}

export interface RemoteScipBinding {
  id: string;
  repoId: string;
  nodeId: string;
  branch: string;
  variant: string; // e.g. "qnx", "android", "tbox"
  remoteProjectRoot: string;
  remoteCompdbPath: string;
  targetTriple?: string;
  sysroot?: string;
  extraArgs?: string[];
  jobs?: number;
  sample?: number;
  /** Optional daily scheduled trigger time in local 24h "HH:MM" format (e.g. "03:00") */
  scheduleTime?: string;
  /** Last local calendar date ("YYYY-MM-DD") this binding was auto-triggered by schedule */
  lastScheduledDate?: string;
  /** Optional Stage 1: run git fetch/checkout/pull in remoteProjectRoot before build/SCIP */
  autoGitPull?: boolean;
  /** Optional Stage 2: shell build command in remoteProjectRoot to refresh compile_commands.json */
  remoteBuildCommand?: string;
  createdAt: string;
  updatedAt: string;
}

export interface RemoteFullBuildModule {
  repoId: string;
  branch: string;
  /** Module source root (relative to workspaceRoot or absolute POSIX path) */
  modulePath: string;
  /** Module-specific compile_commands.json path (relative to workspaceRoot or absolute POSIX path) */
  compdbPath: string;
  extraArgs?: string[];
}

export interface RemoteFullBuildGroup {
  id: string;
  name: string;
  nodeId: string;
  variant: string; // e.g. "qnx", "android", "tbox"
  /** Top-level full-source workspace root on the remote build machine */
  workspaceRoot: string;
  /** Optional Stage 1 command run ONCE in workspaceRoot to sync full source tree (e.g. repo sync) */
  syncCommand?: string;
  /** Stage 2 command run ONCE in workspaceRoot to build all modules and generate each module's compile_commands.json */
  buildCommand: string;
  /** Optional shared compile_commands.json fallback if a module omits its own compdbPath */
  sharedCompdbPath?: string;
  targetTriple?: string;
  sysroot?: string;
  extraArgs?: string[];
  jobs?: number;
  scheduleTime?: string;
  lastScheduledDate?: string;
  modules: RemoteFullBuildModule[];
  createdAt: string;
  updatedAt: string;
}

export interface RemoteFullBuildModuleResult {
  repoId: string;
  branch: string;
  state: "completed" | "failed";
  commitSha?: string;
  symbolCount?: number;
  occurrenceCount?: number;
  failedFileCount?: number;
  missingHeaderCount?: number;
  error?: string;
}

export interface RemoteScipFailedFile {
  file: string;
  line?: number;
  reason: string;
  count: number;
}

export interface RemoteScipMissingHeader {
  header: string;
  count: number;
  sampleFiles: string[];
}

export type RemoteScipJobState =
  | "queued"
  | "connecting"
  | "deploying_scip"
  | "updating_code"
  | "building"
  | "uploading_script"
  | "indexing"
  | "downloading_scip"
  | "importing"
  | "completed"
  | "failed";

export interface RemoteScipJob {
  jobId: string;
  kind?: "module" | "full_build";
  bindingId?: string;
  groupId?: string;
  groupName?: string;
  trigger?: "manual" | "scheduled";
  skipBuild?: boolean;
  repoId: string;
  branch: string;
  variant: string;
  nodeId: string;
  nodeName: string;
  state: RemoteScipJobState;
  percent: number;
  currentStep: string;
  startedAt: string;
  finishedAt?: string;
  commitSha?: string;
  symbolCount?: number;
  occurrenceCount?: number;
  totalCompileEntries?: number;
  failedFiles?: RemoteScipFailedFile[];
  missingHeaders?: RemoteScipMissingHeader[];
  moduleResults?: RemoteFullBuildModuleResult[];
  error?: string;
  logs: string[];
}
