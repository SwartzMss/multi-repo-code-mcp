import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type {
  RemoteBuildNode,
  RemoteBuildNodePublic,
  RemoteFullBuildGroup,
  RemoteFullBuildModule,
  RemoteScipBinding,
} from "../types.js";

const ENC_PREFIX = "enc:v1:";

interface PersistedRemoteData {
  nodes: RemoteBuildNode[];
  bindings: RemoteScipBinding[];
  fullBuilds?: RemoteFullBuildGroup[];
}

export interface UpsertNodeInput {
  id?: string;
  name: string;
  platform: string;
  host: string;
  port?: number;
  username: string;
  authType: "key" | "password";
  privateKeyPath?: string;
  /** Plaintext SSH password or inline PEM private key (encrypted before writing to disk) */
  secret?: string;
  /** Optional plaintext passphrase for encrypted private keys */
  passphrase?: string;
  scipClangPath?: string;
  nodePath?: string;
  workDir?: string;
  defaultSysroot?: string;
  defaultTarget?: string;
  envSetupCmd?: string;
  description?: string;
}

export interface UpsertFullBuildGroupInput {
  id?: string;
  name: string;
  nodeId: string;
  variant: string;
  workspaceRoot?: string;
  syncCommand?: string;
  buildCommand: string;
  sharedCompdbPath?: string;
  targetTriple?: string;
  sysroot?: string;
  extraArgs?: string[];
  jobs?: number;
  scheduleTime?: string;
  modules: RemoteFullBuildModule[];
}

export interface UpsertBindingInput {
  id?: string;
  repoId: string;
  nodeId: string;
  branch: string;
  variant: string;
  remoteProjectRoot?: string;
  remoteCompdbPath?: string;
  targetTriple?: string;
  sysroot?: string;
  extraArgs?: string[];
  jobs?: number;
  sample?: number;
  scheduleTime?: string;
  autoGitPull?: boolean;
  remoteBuildCommand?: string;
}

export function normalizeScheduleTime(raw?: string): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(trimmed)) {
    throw new Error(`定时触发时间格式无效（需为 24 小时制 HH:MM，如 03:00）: ${trimmed}`);
  }
  return trimmed;
}

function deriveAesKey(seed: string): Buffer {
  return crypto.createHash("sha256").update(`${seed}:remote-node-aes256-v1`).digest();
}

export function encryptNodeSecret(plaintext: string, seed: string): string {
  const key = deriveAesKey(seed);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

export function decryptNodeSecret(encoded: string, seed: string): string {
  if (!encoded.startsWith(ENC_PREFIX)) {
    return encoded;
  }
  const rest = encoded.slice(ENC_PREFIX.length);
  const parts = rest.split(":");
  if (parts.length !== 3) {
    throw new Error("Malformed encrypted remote node credential");
  }
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveAesKey(seed);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function slugifyId(raw: string, fallbackPrefix: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || `${fallbackPrefix}-${crypto.randomBytes(3).toString("hex")}`;
}

export function toPublicRemoteNode(node: RemoteBuildNode): RemoteBuildNodePublic {
  return {
    id: node.id,
    name: node.name,
    platform: node.platform,
    host: node.host,
    port: node.port,
    username: node.username,
    authType: node.authType,
    privateKeyPath: node.privateKeyPath,
    hasSecret: Boolean(node.encryptedSecret),
    hasPassphrase: Boolean(node.encryptedPassphrase),
    scipClangPath: node.scipClangPath,
    nodePath: node.nodePath || "node",
    workDir: node.workDir || "~/code-mcp-workspace",
    defaultSysroot: node.defaultSysroot,
    defaultTarget: node.defaultTarget,
    envSetupCmd: node.envSetupCmd,
    description: node.description,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
  };
}

/**
 * Atomic JSON store for remote Linux build nodes and repository SCIP bindings.
 * All SSH passwords / PEM secrets are encrypted at rest with AES-256-GCM and never returned by APIs.
 */
export class RemoteNodesStore {
  private readonly filePath: string;
  private readonly secretSeed: string;
  private data: PersistedRemoteData = { nodes: [], bindings: [], fullBuilds: [] };

  constructor(filePath: string, secretSeed: string) {
    this.filePath = path.resolve(filePath);
    this.secretSeed = secretSeed;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) {
      this.data = { nodes: [], bindings: [], fullBuilds: [] };
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedRemoteData>;
      this.data = {
        nodes: Array.isArray(parsed.nodes) ? parsed.nodes : [],
        bindings: Array.isArray(parsed.bindings) ? parsed.bindings : [],
        fullBuilds: Array.isArray(parsed.fullBuilds) ? parsed.fullBuilds : [],
      };
    } catch {
      this.data = { nodes: [], bindings: [], fullBuilds: [] };
    }
  }

  private saveAtomic(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o600,
    });
    fs.renameSync(tmp, this.filePath);
  }

  listNodesPublic(): RemoteBuildNodePublic[] {
    return this.data.nodes
      .map(toPublicRemoteNode)
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  getNodeInternal(id: string): RemoteBuildNode | undefined {
    return this.data.nodes.find((n) => n.id === id);
  }

  decryptNodeCredentials(node: RemoteBuildNode): { secret?: string; passphrase?: string } {
    return {
      secret: node.encryptedSecret ? decryptNodeSecret(node.encryptedSecret, this.secretSeed) : undefined,
      passphrase: node.encryptedPassphrase
        ? decryptNodeSecret(node.encryptedPassphrase, this.secretSeed)
        : undefined,
    };
  }

  upsertNode(input: UpsertNodeInput): RemoteBuildNodePublic {
    const now = new Date().toISOString();
    const existing = input.id ? this.data.nodes.find((n) => n.id === input.id) : undefined;
    const id = existing
      ? existing.id
      : (() => {
          let base = slugifyId(input.id || input.name, "node");
          if (this.data.nodes.some((n) => n.id === base)) {
            base = `${base}-${crypto.randomBytes(2).toString("hex")}`;
          }
          return base;
        })();

    const encryptedSecret =
      input.secret && input.secret.length > 0
        ? encryptNodeSecret(input.secret, this.secretSeed)
        : existing?.encryptedSecret;
    const encryptedPassphrase =
      input.passphrase && input.passphrase.length > 0
        ? encryptNodeSecret(input.passphrase, this.secretSeed)
        : existing?.encryptedPassphrase;

    const record: RemoteBuildNode = {
      id,
      name: input.name.trim(),
      platform: input.platform.trim().toLowerCase() || "qnx",
      host: input.host.trim(),
      port: Math.max(1, Math.min(65535, Math.floor(input.port ?? 22))),
      username: input.username.trim(),
      authType: input.authType,
      privateKeyPath: input.privateKeyPath?.trim() || undefined,
      encryptedSecret,
      encryptedPassphrase,
      scipClangPath: (input.scipClangPath ?? "").trim(),
      nodePath: input.nodePath?.trim() || "node",
      workDir: input.workDir?.trim() || "~/code-mcp-workspace",
      defaultSysroot: input.defaultSysroot?.trim() || undefined,
      defaultTarget: input.defaultTarget?.trim() || undefined,
      envSetupCmd: input.envSetupCmd?.trim() || undefined,
      description: input.description?.trim() || undefined,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      this.data.nodes = this.data.nodes.map((n) => (n.id === id ? record : n));
    } else {
      this.data.nodes.push(record);
    }
    this.saveAtomic();
    return toPublicRemoteNode(record);
  }

  deleteNode(id: string): boolean {
    const before = this.data.nodes.length;
    this.data.nodes = this.data.nodes.filter((n) => n.id !== id);
    if (this.data.nodes.length === before) return false;
    this.data.bindings = this.data.bindings.filter((b) => b.nodeId !== id);
    this.data.fullBuilds = (this.data.fullBuilds ?? []).filter((g) => g.nodeId !== id);
    this.saveAtomic();
    return true;
  }

  updateNodeScipClangPath(nodeId: string, scipClangPath: string): RemoteBuildNodePublic | undefined {
    const existing = this.data.nodes.find((n) => n.id === nodeId);
    if (!existing) return undefined;
    const trimmed = scipClangPath.trim();
    if (!trimmed) return toPublicRemoteNode(existing);
    const updated: RemoteBuildNode = {
      ...existing,
      scipClangPath: trimmed,
      updatedAt: new Date().toISOString(),
    };
    this.data.nodes = this.data.nodes.map((n) => (n.id === nodeId ? updated : n));
    this.saveAtomic();
    return toPublicRemoteNode(updated);
  }

  listBindings(repoId?: string): RemoteScipBinding[] {
    const list = repoId
      ? this.data.bindings.filter((b) => b.repoId === repoId)
      : [...this.data.bindings];
    return list.sort(
      (a, b) =>
        a.repoId.localeCompare(b.repoId) ||
        a.branch.localeCompare(b.branch) ||
        a.variant.localeCompare(b.variant)
    );
  }

  getBinding(id: string): RemoteScipBinding | undefined {
    return this.data.bindings.find((b) => b.id === id);
  }

  upsertBinding(input: UpsertBindingInput): RemoteScipBinding {
    if (!this.getNodeInternal(input.nodeId)) {
      throw new Error(`远端编译机不存在: ${input.nodeId}`);
    }
    const now = new Date().toISOString();
    const existing = input.id
      ? this.data.bindings.find((b) => b.id === input.id)
      : this.data.bindings.find(
          (b) =>
            b.repoId === input.repoId.trim() &&
            b.branch === input.branch.trim() &&
            b.variant === input.variant.trim().toLowerCase()
        );
    const id = existing
      ? existing.id
      : slugifyId(`${input.repoId}-${input.branch}-${input.variant}`, "bind");

    const scheduleTime =
      input.scheduleTime !== undefined
        ? normalizeScheduleTime(input.scheduleTime)
        : existing?.scheduleTime;
    const keepLastDate =
      existing && existing.scheduleTime === scheduleTime ? existing.lastScheduledDate : undefined;

    const record: RemoteScipBinding = {
      id,
      repoId: input.repoId.trim(),
      nodeId: input.nodeId.trim(),
      branch: input.branch.trim() || "main",
      variant: input.variant.trim().toLowerCase() || "default",
      remoteProjectRoot: (input.remoteProjectRoot ?? "").trim(),
      remoteCompdbPath: (input.remoteCompdbPath ?? "").trim(),
      targetTriple: input.targetTriple?.trim() || undefined,
      sysroot: input.sysroot?.trim() || undefined,
      extraArgs: (input.extraArgs ?? []).map((s) => s.trim()).filter(Boolean),
      jobs: typeof input.jobs === "number" && input.jobs > 0 ? Math.floor(input.jobs) : undefined,
      sample: typeof input.sample === "number" && input.sample > 0 ? Math.floor(input.sample) : undefined,
      scheduleTime,
      lastScheduledDate: keepLastDate,
      autoGitPull: input.autoGitPull !== undefined ? Boolean(input.autoGitPull) : true,
      remoteBuildCommand: input.remoteBuildCommand?.trim() || undefined,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      this.data.bindings = this.data.bindings.map((b) => (b.id === id ? record : b));
    } else {
      this.data.bindings.push(record);
    }
    this.saveAtomic();
    return record;
  }

  updateBindingSchedule(
    bindingId: string,
    patch: { scheduleTime?: string; autoGitPull?: boolean; remoteBuildCommand?: string }
  ): RemoteScipBinding | undefined {
    const existing = this.data.bindings.find((b) => b.id === bindingId);
    if (!existing) return undefined;
    const nextSchedule =
      patch.scheduleTime !== undefined
        ? normalizeScheduleTime(patch.scheduleTime)
        : existing.scheduleTime;
    const updated: RemoteScipBinding = {
      ...existing,
      scheduleTime: nextSchedule,
      lastScheduledDate:
        nextSchedule === existing.scheduleTime ? existing.lastScheduledDate : undefined,
      autoGitPull:
        patch.autoGitPull !== undefined ? Boolean(patch.autoGitPull) : existing.autoGitPull,
      remoteBuildCommand:
        patch.remoteBuildCommand !== undefined
          ? patch.remoteBuildCommand.trim() || undefined
          : existing.remoteBuildCommand,
      updatedAt: new Date().toISOString(),
    };
    this.data.bindings = this.data.bindings.map((b) => (b.id === bindingId ? updated : b));
    this.saveAtomic();
    return updated;
  }

  markBindingScheduledRun(bindingId: string, ymd: string): void {
    const existing = this.data.bindings.find((b) => b.id === bindingId);
    if (!existing) return;
    existing.lastScheduledDate = ymd;
    this.saveAtomic();
  }

  deleteBinding(id: string): boolean {
    const before = this.data.bindings.length;
    this.data.bindings = this.data.bindings.filter((b) => b.id !== id);
    if (this.data.bindings.length === before) return false;
    this.saveAtomic();
    return true;
  }

  removeRepoBindings(repoId: string): void {
    const before = this.data.bindings.length;
    this.data.bindings = this.data.bindings.filter((b) => b.repoId !== repoId);
    let changed = this.data.bindings.length !== before;
    const groups = this.data.fullBuilds ?? [];
    for (const g of groups) {
      const mBefore = g.modules.length;
      g.modules = g.modules.filter((m) => m.repoId !== repoId);
      if (g.modules.length !== mBefore) changed = true;
    }
    if (changed) {
      this.saveAtomic();
    }
  }

  /* --- Full-Source Build Groups (1 full build -> N module repositories) --- */
  listFullBuilds(): RemoteFullBuildGroup[] {
    return [...(this.data.fullBuilds ?? [])].sort((a, b) => a.name.localeCompare(b.name));
  }

  getFullBuild(id: string): RemoteFullBuildGroup | undefined {
    return (this.data.fullBuilds ?? []).find((g) => g.id === id);
  }

  upsertFullBuild(input: UpsertFullBuildGroupInput): RemoteFullBuildGroup {
    if (!this.getNodeInternal(input.nodeId)) {
      throw new Error(`远端编译机不存在: ${input.nodeId}`);
    }
    const groups = this.data.fullBuilds ?? [];
    const now = new Date().toISOString();
    const existing = input.id ? groups.find((g) => g.id === input.id) : undefined;
    const id = existing
      ? existing.id
      : (() => {
          let base = slugifyId(input.id || `${input.name}-${input.variant}`, "full");
          if (groups.some((g) => g.id === base)) {
            base = `${base}-${crypto.randomBytes(2).toString("hex")}`;
          }
          return base;
        })();

    const scheduleTime =
      input.scheduleTime !== undefined
        ? normalizeScheduleTime(input.scheduleTime)
        : existing?.scheduleTime;
    const keepLastDate =
      existing && existing.scheduleTime === scheduleTime ? existing.lastScheduledDate : undefined;

    const cleanedModules: RemoteFullBuildModule[] = (input.modules ?? [])
      .map((m) => ({
        repoId: m.repoId.trim(),
        branch: m.branch.trim() || "main",
        modulePath: (m.modulePath ?? "").trim(),
        compdbPath: (m.compdbPath ?? "").trim(),
        extraArgs: (m.extraArgs ?? []).map((s) => s.trim()).filter(Boolean),
      }))
      .filter((m) => m.repoId);

    if (cleanedModules.length === 0) {
      throw new Error("全量源码构建组至少需要勾选 1 个模块仓库");
    }

    const record: RemoteFullBuildGroup = {
      id,
      name: input.name.trim(),
      nodeId: input.nodeId.trim(),
      variant: input.variant.trim().toLowerCase() || "qnx",
      workspaceRoot: (input.workspaceRoot ?? "").trim().replace(/\/+$/, ""),
      syncCommand: input.syncCommand?.trim() || undefined,
      buildCommand: input.buildCommand.trim(),
      sharedCompdbPath: input.sharedCompdbPath?.trim() || undefined,
      targetTriple: input.targetTriple?.trim() || undefined,
      sysroot: input.sysroot?.trim() || undefined,
      extraArgs: (input.extraArgs ?? []).map((s) => s.trim()).filter(Boolean),
      jobs: typeof input.jobs === "number" && input.jobs > 0 ? Math.floor(input.jobs) : undefined,
      scheduleTime,
      lastScheduledDate: keepLastDate,
      modules: cleanedModules,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      this.data.fullBuilds = groups.map((g) => (g.id === id ? record : g));
    } else {
      this.data.fullBuilds = [...groups, record];
    }
    this.saveAtomic();
    return record;
  }

  updateFullBuildSchedule(
    groupId: string,
    patch: { scheduleTime?: string }
  ): RemoteFullBuildGroup | undefined {
    const groups = this.data.fullBuilds ?? [];
    const existing = groups.find((g) => g.id === groupId);
    if (!existing) return undefined;
    const nextSchedule =
      patch.scheduleTime !== undefined
        ? normalizeScheduleTime(patch.scheduleTime)
        : existing.scheduleTime;
    const updated: RemoteFullBuildGroup = {
      ...existing,
      scheduleTime: nextSchedule,
      lastScheduledDate:
        nextSchedule === existing.scheduleTime ? existing.lastScheduledDate : undefined,
      updatedAt: new Date().toISOString(),
    };
    this.data.fullBuilds = groups.map((g) => (g.id === groupId ? updated : g));
    this.saveAtomic();
    return updated;
  }

  markFullBuildScheduledRun(groupId: string, ymd: string): void {
    const existing = (this.data.fullBuilds ?? []).find((g) => g.id === groupId);
    if (!existing) return;
    existing.lastScheduledDate = ymd;
    this.saveAtomic();
  }

  deleteFullBuild(id: string): boolean {
    const groups = this.data.fullBuilds ?? [];
    const next = groups.filter((g) => g.id !== id);
    if (next.length === groups.length) return false;
    this.data.fullBuilds = next;
    this.saveAtomic();
    return true;
  }
}
