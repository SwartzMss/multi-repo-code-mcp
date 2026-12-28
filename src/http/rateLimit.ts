export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

/**
 * Per-user sliding window rate limiter to protect Zoekt and Git provider APIs
 * from runaway Agent tool loops without penalizing teammates behind a shared NAT IP.
 */
export class UserRateLimiter {
  private readonly windows = new Map<string, number[]>();
  private readonly maxPerMinute: number;
  private readonly windowMs = 60_000;
  private readonly pruneThreshold = 2000;

  constructor(maxPerMinute: number) {
    this.maxPerMinute = maxPerMinute;
  }

  check(userId: string, now = Date.now()): RateLimitResult {
    if (this.maxPerMinute <= 0) {
      return { allowed: true, remaining: Number.MAX_SAFE_INTEGER, retryAfterSeconds: 0 };
    }

    const cutoff = now - this.windowMs;
    if (this.windows.size > this.pruneThreshold) {
      for (const [uid, times] of this.windows.entries()) {
        if (times.length === 0 || times[times.length - 1] <= cutoff) {
          this.windows.delete(uid);
        }
      }
    }

    const timestamps = (this.windows.get(userId) ?? []).filter((t) => t > cutoff);

    if (timestamps.length >= this.maxPerMinute) {
      const oldest = timestamps[0];
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000));
      this.windows.set(userId, timestamps);
      return { allowed: false, remaining: 0, retryAfterSeconds };
    }

    timestamps.push(now);
    this.windows.set(userId, timestamps);
    return {
      allowed: true,
      remaining: Math.max(0, this.maxPerMinute - timestamps.length),
      retryAfterSeconds: 0,
    };
  }
}
