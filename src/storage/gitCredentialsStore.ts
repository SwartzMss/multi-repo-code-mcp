import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ENC_PREFIX = "enc:v1:";

export interface GitCredentialRecord {
  id: string;
  name: string;
  provider: "gitlab" | "github";
  /** Optional hostname or origin filter (e.g. "gitlab.corp.com"); empty matches any host for the provider */
  host?: string;
  username: string;
  /** AES-256-GCM encrypted Personal Access Token (never returned via API) */
  encryptedToken: string;
  tokenMask: string;
  verifiedUser?: string;
  lastVerifiedAt?: string;
  createdAt: string;
  updatedAt: string;
}

export interface GitCredentialPublic {
  id: string;
  name: string;
  provider: "gitlab" | "github";
  host?: string;
  username: string;
  tokenMask: string;
  verifiedUser?: string;
  lastVerifiedAt?: string;
  boundRepoCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertGitCredentialInput {
  id?: string;
  name: string;
  provider: "gitlab" | "github";
  host?: string;
  username?: string;
  token?: string;
}

export interface ResolvedGitCandidate {
  /** Credential ID, "__env__", or "__anonymous__" */
  id: string;
  name: string;
  username: string;
  token: string;
  fromPool: boolean;
}

interface PersistedGitCredentialsFile {
  credentials: GitCredentialRecord[];
  /** Silent cache: repoId -> last working credentialId for fast-path reuse */
  repoBindings: Record<string, string>;
}

function deriveKey(seed: string): Buffer {
  return crypto.createHash("sha256").update(`${seed}:git-cred-aes256-v1`).digest();
}

function encryptToken(plaintext: string, seed: string): string {
  const key = deriveKey(seed);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

function decryptToken(encoded: string, seed: string): string {
  if (!encoded.startsWith(ENC_PREFIX)) return encoded;
  const parts = encoded.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("Malformed encrypted Git credential");
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveKey(seed);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  const decrypted = Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]);
  return decrypted.toString("utf8");
}

function maskToken(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length <= 8) return "****";
  return `${trimmed.slice(0, 4)}****${trimmed.slice(-4)}`;
}

function normalizeHostFilter(raw?: string): string | undefined {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return undefined;
  try {
    if (/^https?:\/\//i.test(trimmed)) {
      return new URL(trimmed).host.toLowerCase();
    }
  } catch {
    // fallback below
  }
  return trimmed.replace(/^\/+|\/+$/g, "").toLowerCase() || undefined;
}

function extractUrlHost(remoteUrl?: string): string | undefined {
  if (!remoteUrl) return undefined;
  const trimmed = remoteUrl.trim();
  try {
    if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
      return new URL(trimmed).host.toLowerCase();
    }
  } catch {
    // fallback
  }
  const scp = /^[^@\s]+@([^:\s]+):/.exec(trimmed);
  return scp ? scp[1].toLowerCase() : undefined;
}

function slugifyId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return clean || `cred-${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * Atomic, AES-256-GCM encrypted pool of multiple read-only Git Personal Access Tokens (PATs).
 * Supports automatic credential discovery across dispersed repo permissions without requiring
 * manual per-repo credential selection.
 */
export class GitCredentialsStore {
  private readonly filePath: string;
  private readonly secretSeed: string;
  private data: PersistedGitCredentialsFile = { credentials: [], repoBindings: {} };

  constructor(filePath: string, secretSeed: string) {
    this.filePath = path.resolve(filePath);
    this.secretSeed = secretSeed;
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) {
      this.data = { credentials: [], repoBindings: {} };
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<PersistedGitCredentialsFile>;
      this.data = {
        credentials: Array.isArray(parsed.credentials) ? parsed.credentials : [],
        repoBindings:
          parsed.repoBindings && typeof parsed.repoBindings === "object"
            ? { ...parsed.repoBindings }
            : {},
      };
    } catch {
      this.data = { credentials: [], repoBindings: {} };
    }
  }

  private saveAtomic(): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  listPublic(): GitCredentialPublic[] {
    const counts = new Map<string, number>();
    for (const credId of Object.values(this.data.repoBindings)) {
      counts.set(credId, (counts.get(credId) ?? 0) + 1);
    }
    return this.data.credentials
      .map((c) => ({
        id: c.id,
        name: c.name,
        provider: c.provider,
        host: c.host,
        username: c.username,
        tokenMask: c.tokenMask,
        verifiedUser: c.verifiedUser,
        lastVerifiedAt: c.lastVerifiedAt,
        boundRepoCount: counts.get(c.id) ?? 0,
        createdAt: c.createdAt,
        updatedAt: c.updatedAt,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }

  count(): number {
    return this.data.credentials.length;
  }

  getById(id: string): GitCredentialRecord | undefined {
    return this.data.credentials.find((c) => c.id === id);
  }

  decryptCredentialToken(rec: GitCredentialRecord): string {
    return decryptToken(rec.encryptedToken, this.secretSeed);
  }

  upsert(input: UpsertGitCredentialInput): GitCredentialPublic {
    const now = new Date().toISOString();
    const existing = input.id ? this.data.credentials.find((c) => c.id === input.id) : undefined;
    const rawToken = (input.token ?? "").trim();

    if (!existing && !rawToken) {
      throw new Error("新增凭据时必须填写 Personal Access Token");
    }

    const id = existing
      ? existing.id
      : (() => {
          let base = slugifyId(input.name);
          if (this.data.credentials.some((c) => c.id === base)) {
            base = `${base}-${crypto.randomBytes(2).toString("hex")}`;
          }
          return base;
        })();

    const defaultUser = input.provider === "github" ? "x-access-token" : "oauth2";
    const encryptedToken = rawToken
      ? encryptToken(rawToken, this.secretSeed)
      : existing!.encryptedToken;
    const tokenMask = rawToken ? maskToken(rawToken) : existing!.tokenMask;

    const record: GitCredentialRecord = {
      id,
      name: input.name.trim(),
      provider: input.provider,
      host: normalizeHostFilter(input.host),
      username: (input.username ?? "").trim() || defaultUser,
      encryptedToken,
      tokenMask,
      verifiedUser: rawToken ? undefined : existing?.verifiedUser,
      lastVerifiedAt: rawToken ? undefined : existing?.lastVerifiedAt,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      this.data.credentials = this.data.credentials.map((c) => (c.id === id ? record : c));
    } else {
      this.data.credentials.push(record);
    }
    this.saveAtomic();
    return this.listPublic().find((c) => c.id === id)!;
  }

  delete(id: string): boolean {
    const before = this.data.credentials.length;
    this.data.credentials = this.data.credentials.filter((c) => c.id !== id);
    if (this.data.credentials.length === before) return false;
    for (const [repoId, credId] of Object.entries(this.data.repoBindings)) {
      if (credId === id) delete this.data.repoBindings[repoId];
    }
    this.saveAtomic();
    return true;
  }

  recordRepoMatch(repoId: string, credentialId: string): void {
    if (!repoId || !credentialId || credentialId.startsWith("__")) return;
    if (!this.data.credentials.some((c) => c.id === credentialId)) return;
    if (this.data.repoBindings[repoId] === credentialId) return;
    this.data.repoBindings[repoId] = credentialId;
    this.saveAtomic();
  }

  removeRepoBinding(repoId: string): void {
    if (!(repoId in this.data.repoBindings)) return;
    delete this.data.repoBindings[repoId];
    this.saveAtomic();
  }

  /**
   * Builds an ordered list of candidate credentials to try automatically for a repo/URL:
   *  1. Last known working credential for `repoId` (fast-path, zero wasted probes)
   *  2. Host-matched pool credentials for the provider
   *  3. Wildcard (no host filter) pool credentials for the provider
   *  4. `.env` deploy token fallback (if configured)
   *  5. Anonymous / native host Git credentials fallback
   */
  getCandidatesForRepo(opts: {
    repoId?: string;
    provider: "gitlab" | "github" | "local";
    remoteUrl?: string;
    envFallback?: {
      gitlabDeployToken?: string;
      gitlabDeployUser?: string;
      githubDeployToken?: string;
    };
  }): ResolvedGitCandidate[] {
    if (opts.provider === "local") {
      return [{ id: "__anonymous__", name: "anonymous", username: "", token: "", fromPool: false }];
    }

    const urlHost = extractUrlHost(opts.remoteUrl);
    const matchesHost = (rec: GitCredentialRecord): boolean => {
      if (!rec.host) return true;
      if (!urlHost) return true;
      return rec.host === urlHost || urlHost.startsWith(`${rec.host}:`) || rec.host.startsWith(`${urlHost}:`);
    };

    const seenIds = new Set<string>();
    const out: ResolvedGitCandidate[] = [];
    const pushPoolRec = (rec: GitCredentialRecord) => {
      if (seenIds.has(rec.id)) return;
      seenIds.add(rec.id);
      try {
        const token = decryptToken(rec.encryptedToken, this.secretSeed);
        if (!token) return;
        out.push({
          id: rec.id,
          name: rec.name,
          username: rec.username || (rec.provider === "github" ? "x-access-token" : "oauth2"),
          token,
          fromPool: true,
        });
      } catch {
        // skip corrupted record cleanly
      }
    };

    // 1. Cached winner for this repoId first
    const cachedId = opts.repoId ? this.data.repoBindings[opts.repoId] : undefined;
    if (cachedId) {
      const cachedRec = this.data.credentials.find(
        (c) => c.id === cachedId && c.provider === opts.provider && matchesHost(c)
      );
      if (cachedRec) pushPoolRec(cachedRec);
    }

    // 2. Host-specific pool credentials
    const sameProvider = this.data.credentials.filter((c) => c.provider === opts.provider && matchesHost(c));
    for (const rec of sameProvider) {
      if (rec.host) pushPoolRec(rec);
    }
    // 3. Wildcard pool credentials
    for (const rec of sameProvider) {
      if (!rec.host) pushPoolRec(rec);
    }

    // 4. .env fallback
    if (opts.provider === "gitlab" && opts.envFallback?.gitlabDeployToken) {
      out.push({
        id: "__env__",
        name: ".env GITLAB_DEPLOY_TOKEN",
        username: opts.envFallback.gitlabDeployUser || "oauth2",
        token: opts.envFallback.gitlabDeployToken,
        fromPool: false,
      });
    } else if (opts.provider === "github" && opts.envFallback?.githubDeployToken) {
      out.push({
        id: "__env__",
        name: ".env GITHUB_DEPLOY_TOKEN",
        username: "x-access-token",
        token: opts.envFallback.githubDeployToken,
        fromPool: false,
      });
    }

    // 5. Anonymous / native host SSH or credential helper fallback
    out.push({
      id: "__anonymous__",
      name: "免密 / 本机凭据",
      username: "",
      token: "",
      fromPool: false,
    });

    return out;
  }

  /**
   * Verifies a stored PAT against GitLab `/api/v4/user` or GitHub `/user` and updates its verified metadata.
   */
  async verifyCredential(
    id: string,
    defaults: { gitlabUrl: string; githubApiUrl: string },
    fetchImpl: typeof fetch = fetch
  ): Promise<{ ok: boolean; username?: string; error?: string; credential?: GitCredentialPublic }> {
    const rec = this.getById(id);
    if (!rec) {
      return { ok: false, error: `凭据不存在: ${id}` };
    }
    let token: string;
    try {
      token = decryptToken(rec.encryptedToken, this.secretSeed);
    } catch (err) {
      return { ok: false, error: `解密凭据失败: ${err instanceof Error ? err.message : String(err)}` };
    }

    try {
      if (rec.provider === "gitlab") {
        let baseUrl = defaults.gitlabUrl.replace(/\/+$/, "");
        if (rec.host) {
          const scheme = baseUrl.startsWith("http://") ? "http://" : "https://";
          baseUrl = `${scheme}${rec.host}`;
        }
        const res = await fetchImpl(`${baseUrl}/api/v4/user`, {
          headers: { "PRIVATE-TOKEN": token, Accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) {
          return { ok: false, error: `GitLab 校验失败 (HTTP ${res.status})，请检查 Token 是否过期或缺少 read_api 权限` };
        }
        const data = (await res.json()) as { username?: string; name?: string };
        rec.verifiedUser = data.username || data.name || "verified";
        rec.lastVerifiedAt = new Date().toISOString();
        this.saveAtomic();
        return {
          ok: true,
          username: rec.verifiedUser,
          credential: this.listPublic().find((c) => c.id === id),
        };
      }

      const apiBase = defaults.githubApiUrl.replace(/\/+$/, "");
      const res = await fetchImpl(`${apiBase}/user`, {
        headers: {
          Authorization: `Bearer ${token}`,
          Accept: "application/vnd.github+json",
          "User-Agent": "multi-repo-code-mcp",
        },
        signal: AbortSignal.timeout(8_000),
      });
      if (!res.ok) {
        return { ok: false, error: `GitHub 校验失败 (HTTP ${res.status})，请检查 Token 是否有效` };
      }
      const data = (await res.json()) as { login?: string };
      rec.verifiedUser = data.login || "verified";
      rec.lastVerifiedAt = new Date().toISOString();
      this.saveAtomic();
      return {
        ok: true,
        username: rec.verifiedUser,
        credential: this.listPublic().find((c) => c.id === id),
      };
    } catch (err) {
      return {
        ok: false,
        error: `网络或接口调用失败: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
  }
}
