import path from "node:path";
import { readJsonFileSync, writeJsonAtomicSync } from "./jsonFileStore.js";
import { decryptSecret, encryptSecret } from "./secretBox.js";

const AI_SECRET_DOMAIN = "ai-llm-aes256-v1";

export interface AiSettingsRecord {
  enabled: boolean;
  /** OpenAI-compatible base URL (e.g. http://10.x.x.x:8000/v1 or http://127.0.0.1:11434/v1) */
  baseUrl: string;
  model: string;
  /** AES-256-GCM encrypted API key (optional for local Ollama / intranet vLLM) */
  encryptedApiKey?: string;
  apiKeyMask?: string;
  timeoutMs: number;
  maxSteps: number;
  updatedAt: string;
}

export interface AiSettingsPublic {
  enabled: boolean;
  baseUrl: string;
  model: string;
  hasApiKey: boolean;
  apiKeyMask?: string;
  timeoutMs: number;
  maxSteps: number;
  updatedAt: string;
}

export interface AiSettingsUpdateInput {
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  apiKey?: string;
  clearApiKey?: boolean;
  timeoutMs?: number;
  maxSteps?: number;
}

function maskKey(raw: string): string {
  const s = raw.trim();
  if (s.length <= 8) return "****";
  return `${s.slice(0, 4)}****${s.slice(-4)}`;
}

function normalizeBaseUrl(raw: string): string {
  return raw.trim().replace(/\/+$/, "");
}

function clampInt(val: unknown, fallback: number, min: number, max: number): number {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(n)));
}

function defaultSettings(): AiSettingsRecord {
  return {
    enabled: false,
    baseUrl: "",
    model: "",
    encryptedApiKey: undefined,
    apiKeyMask: undefined,
    timeoutMs: 45_000,
    maxSteps: 6,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Atomic JSON store for OpenAI-compatible AI assistant settings (intranet vLLM / Ollama / cloud).
 * Optional API keys are encrypted at rest with AES-256-GCM and never returned in plaintext.
 */
export class AiSettingsStore {
  private readonly filePath: string;
  private readonly secretSeed: string;
  private record: AiSettingsRecord;

  constructor(filePath: string, secretSeed: string) {
    this.filePath = path.resolve(filePath);
    this.secretSeed = secretSeed;
    this.record = defaultSettings();
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const parsed = readJsonFileSync<Partial<AiSettingsRecord>>(this.filePath);
    if (!parsed) {
      this.record = defaultSettings();
      return;
    }
    const base = defaultSettings();
    this.record = {
      ...base,
      ...parsed,
      baseUrl: typeof parsed.baseUrl === "string" ? normalizeBaseUrl(parsed.baseUrl) : "",
      model: typeof parsed.model === "string" ? parsed.model.trim() : "",
      timeoutMs: clampInt(parsed.timeoutMs, 45_000, 5_000, 180_000),
      maxSteps: clampInt(parsed.maxSteps, 6, 1, 12),
    };
  }

  private saveAtomic(): void {
    writeJsonAtomicSync(this.filePath, this.record, { mode: 0o600 });
  }

  getPublic(): AiSettingsPublic {
    return {
      enabled: this.record.enabled,
      baseUrl: this.record.baseUrl,
      model: this.record.model,
      hasApiKey: Boolean(this.record.encryptedApiKey),
      apiKeyMask: this.record.apiKeyMask,
      timeoutMs: this.record.timeoutMs,
      maxSteps: this.record.maxSteps,
      updatedAt: this.record.updatedAt,
    };
  }

  getInternalWithSecrets(): AiSettingsRecord & { apiKey?: string } {
    const apiKey = this.record.encryptedApiKey
      ? decryptSecret(this.record.encryptedApiKey, this.secretSeed, AI_SECRET_DOMAIN)
      : undefined;
    return { ...this.record, apiKey };
  }

  update(patch: AiSettingsUpdateInput): AiSettingsPublic {
    const prev = this.record;
    const baseUrl = patch.baseUrl !== undefined ? normalizeBaseUrl(patch.baseUrl) : prev.baseUrl;
    if (baseUrl && !/^https?:\/\/.+/i.test(baseUrl)) {
      throw new Error("Base URL 必须以 http:// 或 https:// 开头");
    }

    let encryptedApiKey = prev.encryptedApiKey;
    let apiKeyMask = prev.apiKeyMask;
    if (patch.clearApiKey) {
      encryptedApiKey = undefined;
      apiKeyMask = undefined;
    } else if (patch.apiKey && patch.apiKey.trim().length > 0) {
      const cleanKey = patch.apiKey.trim();
      encryptedApiKey = encryptSecret(cleanKey, this.secretSeed, AI_SECRET_DOMAIN);
      apiKeyMask = maskKey(cleanKey);
    }

    this.record = {
      enabled: patch.enabled !== undefined ? Boolean(patch.enabled) : prev.enabled,
      baseUrl,
      model: patch.model !== undefined ? patch.model.trim() : prev.model,
      encryptedApiKey,
      apiKeyMask,
      timeoutMs:
        patch.timeoutMs !== undefined
          ? clampInt(patch.timeoutMs, prev.timeoutMs, 5_000, 180_000)
          : prev.timeoutMs,
      maxSteps:
        patch.maxSteps !== undefined
          ? clampInt(patch.maxSteps, prev.maxSteps, 1, 12)
          : prev.maxSteps,
      updatedAt: new Date().toISOString(),
    };
    this.saveAtomic();
    return this.getPublic();
  }
}
