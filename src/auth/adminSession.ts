import crypto from "node:crypto";
import type { Request, Response } from "express";
import type { AppConfig } from "../config.js";

export const ADMIN_SESSION_COOKIE = "cmcp_session";
const SESSION_TTL_SEC = 7 * 24 * 60 * 60; // 7 days

export type WebRole = "admin" | "guest";

export interface WebSession {
  role: WebRole;
  username?: string;
  via?: "cookie" | "basic" | "token" | "disabled";
}

interface SessionPayload {
  u: string;
  r: "admin";
  iat: number;
  exp: number;
}

export function safeTextEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function signPayload(encodedPayload: string, secret: string): string {
  return crypto.createHmac("sha256", secret).update(encodedPayload).digest("base64url");
}

export function createSignedSessionToken(username: string, secret: string, ttlSec = SESSION_TTL_SEC): string {
  const now = Math.floor(Date.now() / 1000);
  const payload: SessionPayload = {
    u: username,
    r: "admin",
    iat: now,
    exp: now + ttlSec,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const sig = signPayload(encoded, secret);
  return `${encoded}.${sig}`;
}

export function verifySignedSessionToken(token: string, secret: string, expectedUsername: string): SessionPayload | null {
  const dot = token.indexOf(".");
  if (dot <= 0 || dot >= token.length - 1) return null;
  const encoded = token.slice(0, dot);
  const providedSig = token.slice(dot + 1);
  const expectedSig = signPayload(encoded, secret);
  if (!safeTextEqual(providedSig, expectedSig)) return null;

  try {
    const parsed = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")) as Partial<SessionPayload>;
    const now = Math.floor(Date.now() / 1000);
    if (
      parsed.r !== "admin" ||
      typeof parsed.u !== "string" ||
      typeof parsed.exp !== "number" ||
      parsed.exp <= now ||
      !safeTextEqual(parsed.u, expectedUsername)
    ) {
      return null;
    }
    return parsed as SessionPayload;
  } catch {
    return null;
  }
}

export function parseCookieHeader(cookieHeader?: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const rawPair of cookieHeader.split(";")) {
    const idx = rawPair.indexOf("=");
    if (idx <= 0) continue;
    const key = rawPair.slice(0, idx).trim();
    const val = rawPair.slice(idx + 1).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

export function setAdminSessionCookie(req: Request, res: Response, token: string): void {
  const isHttps =
    req.secure ||
    (typeof req.headers["x-forwarded-proto"] === "string" &&
      req.headers["x-forwarded-proto"].split(",")[0].trim().toLowerCase() === "https");
  const parts = [
    `${ADMIN_SESSION_COOKIE}=${encodeURIComponent(token)}`,
    "HttpOnly",
    "SameSite=Lax",
    "Path=/",
    `Max-Age=${SESSION_TTL_SEC}`,
  ];
  if (isHttps) parts.push("Secure");
  res.setHeader("Set-Cookie", parts.join("; "));
}

export function clearAdminSessionCookie(res: Response): void {
  res.setHeader(
    "Set-Cookie",
    `${ADMIN_SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`
  );
}

/**
 * Resolves the caller's Web/Admin session from:
 * 1. Signed HttpOnly session cookie (`cmcp_session`)
 * 2. HTTP Basic Auth matching `adminUsername` + `adminPassword` (headless CLI/CI)
 * 3. Explicit `X-Admin-Token` / `Authorization: Bearer` matching `ADMIN_TOKEN` (CI)
 * If admin auth is explicitly disabled (`ADMIN_PASSWORD=` and no `ADMIN_TOKEN`), grants admin.
 */
export function resolveWebSession(req: Request, config: AppConfig): WebSession {
  if (!config.adminAuthEnabled) {
    return { role: "admin", username: config.adminUsername, via: "disabled" };
  }

  // 1. Signed HttpOnly cookie
  const cookies = parseCookieHeader(req.headers.cookie);
  const cookieToken = cookies[ADMIN_SESSION_COOKIE];
  if (cookieToken) {
    const payload = verifySignedSessionToken(
      cookieToken,
      config.adminSessionSecret,
      config.adminUsername
    );
    if (payload) {
      return { role: "admin", username: payload.u, via: "cookie" };
    }
  }

  // 2. HTTP Basic Auth (for CLI / CI scripts like qnx-scip-index.mjs)
  const authHeader = req.headers.authorization;
  if (config.adminPassword && typeof authHeader === "string" && authHeader.startsWith("Basic ")) {
    try {
      const decoded = Buffer.from(authHeader.slice(6).trim(), "base64").toString("utf8");
      const sep = decoded.indexOf(":");
      if (sep > 0) {
        const user = decoded.slice(0, sep);
        const pass = decoded.slice(sep + 1);
        if (safeTextEqual(user, config.adminUsername) && safeTextEqual(pass, config.adminPassword)) {
          return { role: "admin", username: config.adminUsername, via: "basic" };
        }
      }
    } catch {
      // ignore malformed Basic header
    }
  }

  // 3. Explicit ADMIN_TOKEN header (CI automation)
  if (config.adminToken) {
    const xAdmin = typeof req.headers["x-admin-token"] === "string" ? req.headers["x-admin-token"] : "";
    const bearer =
      typeof authHeader === "string" && authHeader.startsWith("Bearer ")
        ? authHeader.slice(7).trim()
        : "";
    const provided = xAdmin || bearer;
    if (provided && safeTextEqual(provided, config.adminToken)) {
      return { role: "admin", username: "ci-token", via: "token" };
    }
  }

  return { role: "guest" };
}

/**
 * Simple in-memory per-IP rate limiter for login and token-test endpoints.
 */
export class IpAttemptLimiter {
  private readonly buckets = new Map<string, { count: number; resetAt: number }>();

  constructor(
    private readonly maxAttempts: number,
    private readonly windowMs: number,
    private readonly maxKeys = 5_000
  ) {}

  check(ip: string): { allowed: boolean; retryAfterSec: number } {
    const now = Date.now();
    const existing = this.buckets.get(ip);
    if (!existing || existing.resetAt <= now) {
      return { allowed: true, retryAfterSec: 0 };
    }
    if (existing.count >= this.maxAttempts) {
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil((existing.resetAt - now) / 1000)) };
    }
    return { allowed: true, retryAfterSec: 0 };
  }

  record(ip: string): void {
    const now = Date.now();
    const existing = this.buckets.get(ip);
    if (!existing || existing.resetAt <= now) {
      if (this.buckets.size >= this.maxKeys) {
        const firstKey = this.buckets.keys().next().value;
        if (firstKey !== undefined) this.buckets.delete(firstKey);
      }
      this.buckets.set(ip, { count: 1, resetAt: now + this.windowMs });
    } else {
      existing.count += 1;
    }
  }

  reset(ip: string): void {
    this.buckets.delete(ip);
  }
}
