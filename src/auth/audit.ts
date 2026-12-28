import type { AuditEntry, AuthContext } from "../types.js";

export type AuditSink = (entry: AuditEntry) => void;

export class AuditLogger {
  private readonly sink: AuditSink;
  private readonly recent: AuditEntry[] = [];
  private readonly maxRecent: number;

  constructor(sink?: AuditSink, maxRecent = 200) {
    this.maxRecent = maxRecent;
    this.sink =
      sink ??
      ((entry) => {
        // Structured JSON line to stderr so stdout stays clean if ever run in stdio mode
        process.stderr.write(`${JSON.stringify({ type: "audit", ...entry })}\n`);
      });
  }

  log(
    auth: AuthContext | undefined,
    tool: string,
    repos: string[],
    allowed: boolean,
    durationMs: number,
    resultCount?: number,
    detail?: Record<string, unknown>
  ): void {
    const entry: AuditEntry = {
      ts: new Date().toISOString(),
      userId: auth?.userId ?? "anonymous",
      provider: auth?.provider ?? "unknown",
      tool,
      repos,
      allowed,
      durationMs,
      resultCount,
      detail,
    };
    this.recent.unshift(entry);
    if (this.recent.length > this.maxRecent) {
      this.recent.pop();
    }
    this.sink(entry);
  }

  getRecent(limit = 50): AuditEntry[] {
    return this.recent.slice(0, limit);
  }
}
