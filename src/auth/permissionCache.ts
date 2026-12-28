import crypto from "node:crypto";
import type { AuthContext } from "../types.js";

interface CacheEntry {
  value: AuthContext;
  expiresAt: number;
}

export class PermissionCache {
  private readonly store = new Map<string, CacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;

  constructor(ttlMs = 5 * 60 * 1000, maxEntries = 5000) {
    this.ttlMs = ttlMs;
    this.maxEntries = Math.max(100, maxEntries);
  }

  static hashToken(token: string, providerHint?: string): string {
    return crypto
      .createHash("sha256")
      .update(`${providerHint ?? "auto"}:${token}`)
      .digest("hex");
  }

  get(key: string): AuthContext | undefined {
    const entry = this.store.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.store.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key: string, value: AuthContext): void {
    const now = Date.now();
    if (this.store.size >= this.maxEntries) {
      // First prune expired entries
      for (const [k, v] of this.store.entries()) {
        if (now > v.expiresAt) this.store.delete(k);
      }
      // If still full, evict oldest entries (Map preserves insertion order)
      while (this.store.size >= this.maxEntries) {
        const oldestKey = this.store.keys().next().value;
        if (oldestKey === undefined) break;
        this.store.delete(oldestKey);
      }
    }
    this.store.delete(key);
    this.store.set(key, {
      value,
      expiresAt: now + this.ttlMs,
    });
  }

  invalidateAll(): void {
    this.store.clear();
  }

  invalidateUser(userId: string): void {
    for (const [key, entry] of this.store.entries()) {
      if (entry.value.userId === userId) {
        this.store.delete(key);
      }
    }
  }
}
