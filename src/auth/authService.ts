import type { GitAuthProvider } from "../providers/gitProvider.js";
import type { AuthContext, RepoConfig } from "../types.js";
import { PermissionCache } from "./permissionCache.js";

export class AccessDeniedError extends Error {
  constructor(message = "Repository not found or access denied") {
    super(message);
    this.name = "AccessDeniedError";
  }
}

/**
 * Multi-provider authentication service with TTL caching AND Singleflight request coalescing.
 *
 * Under high concurrency (e.g. 50 parallel Agent calls sharing the same user token on a cache miss),
 * Singleflight guarantees only ONE upstream GitLab/GitHub API round-trip is executed while the
 * other 49 callers await the same Promise, preventing Cache Stampede and upstream rate-limiting.
 */
export class AuthService {
  private readonly providers: GitAuthProvider[];
  private readonly cache: PermissionCache;
  private readonly getRepos: () => RepoConfig[];
  private readonly inFlight = new Map<string, Promise<AuthContext | null>>();
  private coalescedCount = 0;

  constructor(
    providers: GitAuthProvider[],
    getRepos: () => RepoConfig[],
    cache: PermissionCache = new PermissionCache()
  ) {
    this.providers = providers;
    this.getRepos = getRepos;
    this.cache = cache;
  }

  getCoalescedCount(): number {
    return this.coalescedCount;
  }

  async authenticate(token: string, providerHint?: string): Promise<AuthContext | null> {
    if (!token) return null;

    const normalizedHint = providerHint?.toLowerCase();
    const cacheKey = PermissionCache.hashToken(token, normalizedHint);
    const cached = this.cache.get(cacheKey);
    if (cached) return cached;

    // Singleflight: coalesce concurrent upstream auth lookups for the same token
    const existingFlight = this.inFlight.get(cacheKey);
    if (existingFlight) {
      this.coalescedCount += 1;
      return existingFlight;
    }

    const flight = this.resolveUpstream(token, normalizedHint, cacheKey);
    this.inFlight.set(cacheKey, flight);
    try {
      return await flight;
    } finally {
      this.inFlight.delete(cacheKey);
    }
  }

  private async resolveUpstream(
    token: string,
    normalizedHint: string | undefined,
    cacheKey: string
  ): Promise<AuthContext | null> {
    const orderedProviders = normalizedHint
      ? this.providers.filter((p) => p.name === normalizedHint)
      : this.providers;

    const configuredRepos = this.getRepos();
    for (const provider of orderedProviders) {
      try {
        const ctx = await provider.authenticate(token, configuredRepos);
        if (ctx) {
          this.cache.set(cacheKey, ctx);
          return ctx;
        }
      } catch {
        // Provider unreachable or token rejected -> try next configured provider
      }
    }

    return null;
  }

  invalidateCache(): void {
    this.cache.invalidateAll();
  }
}

/**
 * Throws a uniform error if the user cannot read the specified repository.
 * Intentionally avoids distinguishing "non-existent" vs "forbidden" to prevent repo enumeration.
 */
export function assertRepoAccess(auth: AuthContext | undefined, repoId: string): void {
  if (!auth || !auth.allowedRepos.has(repoId)) {
    throw new AccessDeniedError();
  }
}

/**
 * Computes the authorized intersection of requested repos and user's allowed repos.
 * - If requested is omitted/empty, returns all repos the user is allowed to read.
 * - If requested contains only unauthorized repos, throws AccessDeniedError.
 */
export function resolveAuthorizedRepos(
  auth: AuthContext | undefined,
  requested?: string[]
): string[] {
  if (!auth) throw new AccessDeniedError("Authentication required");

  if (!requested || requested.length === 0) {
    return [...auth.allowedRepos].sort();
  }

  const effective = requested.filter((id) => auth.allowedRepos.has(id));
  if (effective.length === 0) {
    throw new AccessDeniedError();
  }
  return [...new Set(effective)].sort();
}
