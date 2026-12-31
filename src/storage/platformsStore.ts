import crypto from "node:crypto";
import path from "node:path";
import { readJsonFileSync, writeJsonAtomicSync } from "./jsonFileStore.js";

export interface PlatformItem {
  id: string;
  name: string;
  alias: string;
  /** Optional default build command for single-module builds on this platform */
  moduleBuildCommand?: string;
  /** Optional default build command for full-source builds on this platform */
  fullBuildCommand?: string;
  createdAt: string;
  updatedAt: string;
}

export interface UpsertPlatformInput {
  id?: string;
  name: string;
  alias: string;
  moduleBuildCommand?: string;
  fullBuildCommand?: string;
}

interface PersistedPlatformsFile {
  platforms: PlatformItem[];
}

const SAFE_ALIAS_RE = /^[A-Za-z0-9._-]+$/;

function slugifyId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || `plat-${crypto.randomBytes(3).toString("hex")}`;
}

/**
 * Atomic JSON store for user-defined build platforms / chips (`name` + `alias`).
 * Starts empty by default so administrators configure only their actual platforms.
 */
export class PlatformsStore {
  private readonly filePath: string;
  private platforms: PlatformItem[] = [];

  constructor(filePath: string) {
    this.filePath = path.resolve(filePath);
    this.loadFromDisk();
  }

  private loadFromDisk(): void {
    const parsed = readJsonFileSync<Partial<PersistedPlatformsFile>>(this.filePath);
    this.platforms = Array.isArray(parsed?.platforms) ? parsed.platforms : [];
  }

  private saveAtomic(): void {
    writeJsonAtomicSync(this.filePath, { platforms: this.platforms });
  }

  list(): PlatformItem[] {
    return [...this.platforms].sort((a, b) => a.name.localeCompare(b.name));
  }

  getById(id: string): PlatformItem | undefined {
    return this.platforms.find((p) => p.id === id);
  }

  getByAlias(alias: string): PlatformItem | undefined {
    const clean = alias.trim().toLowerCase();
    if (!clean) return undefined;
    return this.platforms.find((p) => p.alias.toLowerCase() === clean);
  }

  upsert(input: UpsertPlatformInput): PlatformItem {
    const name = input.name.trim();
    const alias = input.alias.trim();
    if (!name) throw new Error("请填写平台名称");
    if (!alias) throw new Error("请填写平台别名（alias）");
    if (!SAFE_ALIAS_RE.test(alias)) {
      throw new Error("平台别名仅允许字母、数字、点、下划线和短横线");
    }

    const existing = input.id ? this.platforms.find((p) => p.id === input.id) : undefined;
    const conflict = this.platforms.find(
      (p) => p.alias.toLowerCase() === alias.toLowerCase() && p.id !== existing?.id
    );
    if (conflict) {
      throw new Error(`平台别名 "${alias}" 已被「${conflict.name}」使用`);
    }

    const now = new Date().toISOString();
    const id = existing
      ? existing.id
      : (() => {
          let base = slugifyId(alias);
          if (this.platforms.some((p) => p.id === base)) {
            base = `${base}-${crypto.randomBytes(2).toString("hex")}`;
          }
          return base;
        })();

    const record: PlatformItem = {
      id,
      name,
      alias,
      moduleBuildCommand: input.moduleBuildCommand?.trim() || undefined,
      fullBuildCommand: input.fullBuildCommand?.trim() || undefined,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };

    if (existing) {
      this.platforms = this.platforms.map((p) => (p.id === id ? record : p));
    } else {
      this.platforms.push(record);
    }
    this.saveAtomic();
    return record;
  }

  delete(id: string): boolean {
    const before = this.platforms.length;
    this.platforms = this.platforms.filter((p) => p.id !== id);
    if (this.platforms.length === before) return false;
    this.saveAtomic();
    return true;
  }
}
