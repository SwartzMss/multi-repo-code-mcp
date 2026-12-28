import crypto from "node:crypto";
import type { AuthContext } from "../types.js";

interface CacheEntry {
  value: AuthContext;
  expiresAt: number;
}

export class PermissionCache {
  private readonly store = new Map<string, CacheEntry>();
  private readonly ttlMs: number;

  constructor(ttlMs = 5 * 60 * 1000) {
    this.ttlMs = ttlMs;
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
    this.store.set(key, {
      value,
      expiresAt: Date.now() + this.ttlMs,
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
