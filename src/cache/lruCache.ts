export interface LruCacheOptions {
  maxEntries?: number;
  maxBytes?: number;
  defaultTtlMs?: number;
}

interface LruEntry<V> {
  value: V;
  sizeBytes: number;
  expiresAt: number;
}

/**
 * Lightweight O(1) LRU cache with entry count, byte budget, and optional TTL.
 * Ideal for immutable Git-commit-keyed content like (repo, commitSha, path) slices,
 * compact repo trees, and symbol outlines.
 */
export class LruCache<V = unknown> {
  private readonly store = new Map<string, LruEntry<V>>();
  private readonly maxEntries: number;
  private readonly maxBytes: number;
  private readonly defaultTtlMs: number;
  private currentBytes = 0;
  private hits = 0;
  private misses = 0;

  constructor(options: LruCacheOptions = {}) {
    this.maxEntries = Math.max(16, options.maxEntries ?? 2000);
    this.maxBytes = Math.max(64 * 1024, options.maxBytes ?? 64 * 1024 * 1024); // 64 MB default
    this.defaultTtlMs = options.defaultTtlMs ?? 0; // 0 = no expiry (for immutable commit SHAs)
  }

  get(key: string): V | undefined {
    const entry = this.store.get(key);
    if (!entry) {
      this.misses += 1;
      return undefined;
    }
    if (entry.expiresAt > 0 && Date.now() > entry.expiresAt) {
      this.delete(key);
      this.misses += 1;
      return undefined;
    }
    // Refresh recency (Map preserves insertion order)
    this.store.delete(key);
    this.store.set(key, entry);
    this.hits += 1;
    return entry.value;
  }

  set(key: string, value: V, sizeBytes?: number, ttlMs?: number): void {
    const estimated = sizeBytes ?? estimateSize(value);
    if (estimated > this.maxBytes) return;

    if (this.store.has(key)) {
      this.delete(key);
    }

    const effectiveTtl = ttlMs ?? this.defaultTtlMs;
    const expiresAt = effectiveTtl > 0 ? Date.now() + effectiveTtl : 0;

    while (
      this.store.size >= this.maxEntries ||
      this.currentBytes + estimated > this.maxBytes
    ) {
      const oldestKey = this.store.keys().next().value;
      if (oldestKey === undefined) break;
      this.delete(oldestKey);
    }

    this.store.set(key, { value, sizeBytes: estimated, expiresAt });
    this.currentBytes += estimated;
  }

  delete(key: string): void {
    const entry = this.store.get(key);
    if (!entry) return;
    this.currentBytes = Math.max(0, this.currentBytes - entry.sizeBytes);
    this.store.delete(key);
  }

  deleteByPrefix(prefix: string): void {
    for (const key of [...this.store.keys()]) {
      if (key.startsWith(prefix)) {
        this.delete(key);
      }
    }
  }

  clear(): void {
    this.store.clear();
    this.currentBytes = 0;
  }

  getStats(): { entries: number; bytes: number; hits: number; misses: number } {
    return {
      entries: this.store.size,
      bytes: this.currentBytes,
      hits: this.hits,
      misses: this.misses,
    };
  }
}

function estimateSize(val: unknown): number {
  if (typeof val === "string") return val.length * 2;
  try {
    return JSON.stringify(val).length * 2;
  } catch {
    return 1024;
  }
}
