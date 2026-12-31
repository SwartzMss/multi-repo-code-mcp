import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const ENC_PREFIX = "enc:v1:";

export type SmtpSecurityMode = "none" | "starttls" | "ssl";

export interface EmailSettingsRecord {
  enabled: boolean;
  smtpHost: string;
  smtpPort: number;
  security: SmtpSecurityMode;
  from: string;
  /** Comma-separated recipient email addresses */
  to: string;
  subjectPrefix: string;
  authEnabled: boolean;
  authUser?: string;
  /** AES-256-GCM encrypted SMTP password (never returned via API) */
  encryptedAuthPass?: string;
  notifyOnScipFail: boolean;
  notifyOnSyncFail: boolean;
  updatedAt: string;
}

export interface EmailSettingsPublic {
  enabled: boolean;
  smtpHost: string;
  smtpPort: number;
  security: SmtpSecurityMode;
  from: string;
  to: string;
  subjectPrefix: string;
  authEnabled: boolean;
  authUser?: string;
  hasAuth: boolean;
  notifyOnScipFail: boolean;
  notifyOnSyncFail: boolean;
  updatedAt: string;
}

export interface EmailSettingsUpdateInput {
  enabled?: boolean;
  smtpHost?: string;
  smtpPort?: number;
  security?: SmtpSecurityMode;
  from?: string;
  to?: string;
  subjectPrefix?: string;
  authEnabled?: boolean;
  authUser?: string;
  authPass?: string;
  notifyOnScipFail?: boolean;
  notifyOnSyncFail?: boolean;
}

function deriveKey(seed: string): Buffer {
  return crypto.createHash("sha256").update(`${seed}:email-smtp-aes256-v1`).digest();
}

function encryptPass(plaintext: string, seed: string): string {
  const key = deriveKey(seed);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${ENC_PREFIX}${iv.toString("base64")}:${tag.toString("base64")}:${encrypted.toString("base64")}`;
}

function decryptPass(encoded: string, seed: string): string {
  if (!encoded.startsWith(ENC_PREFIX)) return encoded;
  const parts = encoded.slice(ENC_PREFIX.length).split(":");
  if (parts.length !== 3) throw new Error("Malformed encrypted SMTP password");
  const [ivB64, tagB64, dataB64] = parts;
  const key = deriveKey(seed);
  const decipher = crypto.createDecipheriv("aes-256-gcm", key, Buffer.from(ivB64, "base64"));
  decipher.setAuthTag(Buffer.from(tagB64, "base64"));
  return Buffer.concat([
    decipher.update(Buffer.from(dataB64, "base64")),
    decipher.final(),
  ]).toString("utf8");
}

function defaultSettings(): EmailSettingsRecord {
  return {
    enabled: false,
    smtpHost: "",
    smtpPort: 25,
    security: "none",
    from: "",
    to: "",
    subjectPrefix: "[Code MCP]",
    authEnabled: false,
    authUser: undefined,
    encryptedAuthPass: undefined,
    notifyOnScipFail: true,
    notifyOnSyncFail: true,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Atomic JSON store for SMTP email notification settings.
 * Defaults to corporate intranet relay style (port 25, no TLS, no auth);
 * optional SMTP passwords are encrypted at rest with AES-256-GCM and never exposed by APIs.
 */
export class EmailSettingsStore {
  private readonly filePath: string;
  private readonly secretSeed: string;
  private record: EmailSettingsRecord;

  constructor(filePath: string, secretSeed: string) {
    this.filePath = path.resolve(filePath);
    this.secretSeed = secretSeed;
    this.record = defaultSettings();
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    if (!fs.existsSync(this.filePath)) {
      this.record = defaultSettings();
      return;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<EmailSettingsRecord>;
      const base = defaultSettings();
      this.record = {
        ...base,
        ...parsed,
        smtpPort:
          typeof parsed.smtpPort === "number" && Number.isFinite(parsed.smtpPort)
            ? Math.max(1, Math.min(65535, Math.floor(parsed.smtpPort)))
            : 25,
        security:
          parsed.security === "ssl" || parsed.security === "starttls" || parsed.security === "none"
            ? parsed.security
            : "none",
      };
    } catch {
      this.record = defaultSettings();
    }
  }

  private saveAtomic(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.record, null, 2), { encoding: "utf8", mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  getPublic(): EmailSettingsPublic {
    return {
      enabled: this.record.enabled,
      smtpHost: this.record.smtpHost,
      smtpPort: this.record.smtpPort,
      security: this.record.security,
      from: this.record.from,
      to: this.record.to,
      subjectPrefix: this.record.subjectPrefix,
      authEnabled: this.record.authEnabled,
      authUser: this.record.authUser,
      hasAuth: Boolean(this.record.authEnabled && this.record.authUser && this.record.encryptedAuthPass),
      notifyOnScipFail: this.record.notifyOnScipFail,
      notifyOnSyncFail: this.record.notifyOnSyncFail,
      updatedAt: this.record.updatedAt,
    };
  }

  getInternalWithSecrets(): EmailSettingsRecord & { authPass?: string } {
    const authPass =
      this.record.authEnabled && this.record.encryptedAuthPass
        ? decryptPass(this.record.encryptedAuthPass, this.secretSeed)
        : undefined;
    return { ...this.record, authPass };
  }

  update(patch: EmailSettingsUpdateInput): EmailSettingsPublic {
    const prev = this.record;
    const authEnabled =
      patch.authEnabled !== undefined ? Boolean(patch.authEnabled) : prev.authEnabled;
    const authUser =
      patch.authUser !== undefined ? patch.authUser.trim() || undefined : prev.authUser;
    let encryptedAuthPass = prev.encryptedAuthPass;
    if (!authEnabled) {
      encryptedAuthPass = undefined;
    } else if (patch.authPass && patch.authPass.length > 0) {
      encryptedAuthPass = encryptPass(patch.authPass, this.secretSeed);
    }

    const security: SmtpSecurityMode =
      patch.security === "ssl" || patch.security === "starttls" || patch.security === "none"
        ? patch.security
        : prev.security;

    const smtpPort =
      patch.smtpPort !== undefined && Number.isFinite(patch.smtpPort)
        ? Math.max(1, Math.min(65535, Math.floor(patch.smtpPort)))
        : prev.smtpPort;

    this.record = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled,
      smtpHost: patch.smtpHost !== undefined ? patch.smtpHost.trim() : prev.smtpHost,
      smtpPort,
      security,
      from: patch.from !== undefined ? patch.from.trim() : prev.from,
      to: patch.to !== undefined ? patch.to.trim() : prev.to,
      subjectPrefix:
        patch.subjectPrefix !== undefined
          ? patch.subjectPrefix.trim() || "[Code MCP]"
          : prev.subjectPrefix,
      authEnabled,
      authUser: authEnabled ? authUser : undefined,
      encryptedAuthPass,
      notifyOnScipFail:
        patch.notifyOnScipFail !== undefined
          ? Boolean(patch.notifyOnScipFail)
          : prev.notifyOnScipFail,
      notifyOnSyncFail:
        patch.notifyOnSyncFail !== undefined
          ? Boolean(patch.notifyOnSyncFail)
          : prev.notifyOnSyncFail,
      updatedAt: new Date().toISOString(),
    };
    this.saveAtomic();
    return this.getPublic();
  }
}
