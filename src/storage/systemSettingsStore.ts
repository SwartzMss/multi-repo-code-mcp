import fs from "node:fs";
import path from "node:path";
import type { AppConfig } from "../config.js";
import type { L1SyncMode, SystemSettings } from "../types.js";

const HHMM_RE = /^(?:[01]\d|2[0-3]):[0-5]\d$/;

export interface SystemSettingsPatch {
  l1SyncMode?: L1SyncMode;
  l1IntervalMinutes?: number;
  l1DailyTime?: string;
  gitFetchDepth?: number;
  scipAutoRefreshLocalRepo?: boolean;
}

function clampInt(raw: unknown, fallback: number, min: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.floor(n), min), max);
}

function normalizeMode(raw: unknown, fallback: L1SyncMode): L1SyncMode {
  return raw === "manual" || raw === "daily" || raw === "interval" ? raw : fallback;
}

function normalizeDailyTime(raw: unknown, fallback: string): string {
  const s = typeof raw === "string" ? raw.trim() : "";
  if (!s) return fallback;
  if (!HHMM_RE.test(s)) {
    throw new Error(`每日定时时间格式无效（需为 24 小时制 HH:MM，如 02:30）: ${s}`);
  }
  return s;
}

/**
 * Atomic JSON store for system-wide scheduling & build pipeline settings.
 * Persisted in `config/system-settings.json` so Web Admin changes survive server restarts.
 */
export class SystemSettingsStore {
  private readonly filePath: string;
  private settings: SystemSettings;

  constructor(filePath: string, config: Pick<AppConfig, "refreshIntervalMinutes" | "gitFetchDepth">) {
    this.filePath = path.resolve(filePath);
    const defaultInterval = config.refreshIntervalMinutes > 0 ? config.refreshIntervalMinutes : 30;
    const defaults: SystemSettings = {
      l1SyncMode: config.refreshIntervalMinutes > 0 ? "interval" : "manual",
      l1IntervalMinutes: clampInt(defaultInterval, 30, 1, 1440),
      l1DailyTime: "02:30",
      gitFetchDepth: clampInt(config.gitFetchDepth, 1, 1, 500),
      scipAutoRefreshLocalRepo: true,
      updatedAt: new Date().toISOString(),
    };
    this.settings = this.loadFromDisk(defaults);
  }

  private loadFromDisk(defaults: SystemSettings): SystemSettings {
    if (!fs.existsSync(this.filePath)) {
      return defaults;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<SystemSettings>;
      return {
        l1SyncMode: normalizeMode(parsed.l1SyncMode, defaults.l1SyncMode),
        l1IntervalMinutes: clampInt(parsed.l1IntervalMinutes, defaults.l1IntervalMinutes, 1, 1440),
        l1DailyTime:
          typeof parsed.l1DailyTime === "string" && HHMM_RE.test(parsed.l1DailyTime.trim())
            ? parsed.l1DailyTime.trim()
            : defaults.l1DailyTime,
        gitFetchDepth: clampInt(parsed.gitFetchDepth, defaults.gitFetchDepth, 1, 500),
        scipAutoRefreshLocalRepo:
          typeof parsed.scipAutoRefreshLocalRepo === "boolean"
            ? parsed.scipAutoRefreshLocalRepo
            : defaults.scipAutoRefreshLocalRepo,
        updatedAt: typeof parsed.updatedAt === "string" ? parsed.updatedAt : defaults.updatedAt,
      };
    } catch {
      return defaults;
    }
  }

  private saveAtomic(): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.settings, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, this.filePath);
  }

  get(): SystemSettings {
    return { ...this.settings };
  }

  update(patch: SystemSettingsPatch): SystemSettings {
    const next: SystemSettings = {
      l1SyncMode:
        patch.l1SyncMode !== undefined
          ? normalizeMode(patch.l1SyncMode, this.settings.l1SyncMode)
          : this.settings.l1SyncMode,
      l1IntervalMinutes:
        patch.l1IntervalMinutes !== undefined
          ? clampInt(patch.l1IntervalMinutes, this.settings.l1IntervalMinutes, 1, 1440)
          : this.settings.l1IntervalMinutes,
      l1DailyTime:
        patch.l1DailyTime !== undefined
          ? normalizeDailyTime(patch.l1DailyTime, this.settings.l1DailyTime)
          : this.settings.l1DailyTime,
      gitFetchDepth:
        patch.gitFetchDepth !== undefined
          ? clampInt(patch.gitFetchDepth, this.settings.gitFetchDepth, 1, 500)
          : this.settings.gitFetchDepth,
      scipAutoRefreshLocalRepo:
        patch.scipAutoRefreshLocalRepo !== undefined
          ? Boolean(patch.scipAutoRefreshLocalRepo)
          : this.settings.scipAutoRefreshLocalRepo,
      updatedAt: new Date().toISOString(),
    };
    this.settings = next;
    this.saveAtomic();
    return { ...this.settings };
  }
}
