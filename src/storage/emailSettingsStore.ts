import path from "node:path";
import { readJsonFileSync, writeJsonAtomicSync } from "./jsonFileStore.js";
import { decryptSecret, encryptSecret } from "./secretBox.js";

const EMAIL_SECRET_DOMAIN = "email-smtp-aes256-v1";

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

function encryptPass(plaintext: string, seed: string): string {
  return encryptSecret(plaintext, seed, EMAIL_SECRET_DOMAIN);
}

function decryptPass(encoded: string, seed: string): string {
  return decryptSecret(encoded, seed, EMAIL_SECRET_DOMAIN);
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
    const parsed = readJsonFileSync<Partial<EmailSettingsRecord>>(this.filePath);
    if (!parsed) {
      this.record = defaultSettings();
      return;
    }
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
  }

  private saveAtomic(): void {
    writeJsonAtomicSync(this.filePath, this.record, { mode: 0o600 });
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
