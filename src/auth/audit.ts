import type { DatabaseSync, StatementSync } from "node:sqlite";
import { openWalSqlite, optimizeAndCloseSqlite } from "../storage/sqliteDb.js";
import type { AuditEntry, AuthContext } from "../types.js";

export type AuditSink = (entry: AuditEntry) => void;

export interface AuditLoggerOptions {
  dbPath?: string;
  maxStoredRows?: number;
}

export class AuditLogger {
  private readonly sink: AuditSink;
  private readonly recent: AuditEntry[] = [];
  private readonly maxRecent: number;
  private readonly db?: DatabaseSync;
  private readonly insertStmt?: StatementSync;
  private readonly selectRecentStmt?: StatementSync;
  private readonly maxStoredRows: number;
  private writesSincePrune = 0;

  constructor(sink?: AuditSink, maxRecent = 200, options?: AuditLoggerOptions) {
    this.maxRecent = maxRecent;
    this.maxStoredRows = Math.max(1000, options?.maxStoredRows ?? 50_000);
    this.sink =
      sink ??
      ((entry) => {
        // Structured JSON line to stderr so stdout stays clean if ever run in stdio mode
        process.stderr.write(`${JSON.stringify({ type: "audit", ...entry })}\n`);
      });

    if (options?.dbPath) {
      this.db = openWalSqlite(options.dbPath);
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          ts TEXT NOT NULL,
          user_id TEXT NOT NULL,
          provider TEXT NOT NULL,
          tool TEXT NOT NULL,
          repos_json TEXT NOT NULL,
          allowed INTEGER NOT NULL,
          duration_ms INTEGER NOT NULL,
          result_count INTEGER,
          detail_json TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_audit_logs_ts ON audit_logs(ts DESC);
      `);
      this.insertStmt = this.db.prepare(`
        INSERT INTO audit_logs (ts, user_id, provider, tool, repos_json, allowed, duration_ms, result_count, detail_json)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      this.selectRecentStmt = this.db.prepare(`
        SELECT ts, user_id, provider, tool, repos_json, allowed, duration_ms, result_count, detail_json
        FROM audit_logs
        ORDER BY id DESC
        LIMIT ?
      `);
    }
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

    if (this.insertStmt && this.db) {
      try {
        this.insertStmt.run(
          entry.ts,
          entry.userId,
          entry.provider,
          entry.tool,
          JSON.stringify(entry.repos),
          entry.allowed ? 1 : 0,
          entry.durationMs,
          entry.resultCount ?? null,
          entry.detail ? JSON.stringify(entry.detail) : null
        );
        this.writesSincePrune += 1;
        if (this.writesSincePrune >= 500) {
          this.writesSincePrune = 0;
          this.db
            .prepare(
              `DELETE FROM audit_logs WHERE id NOT IN (SELECT id FROM audit_logs ORDER BY id DESC LIMIT ?)`
            )
            .run(this.maxStoredRows);
        }
      } catch {
        // Never break MCP request handling if disk audit write temporarily fails
      }
    }

    this.sink(entry);
  }

  getRecent(limit = 50): AuditEntry[] {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    if (this.selectRecentStmt) {
      try {
        const rows = this.selectRecentStmt.all(safeLimit) as Array<{
          ts: string;
          user_id: string;
          provider: string;
          tool: string;
          repos_json: string;
          allowed: number;
          duration_ms: number;
          result_count: number | null;
          detail_json: string | null;
        }>;
        return rows.map((row) => ({
          ts: row.ts,
          userId: row.user_id,
          provider: row.provider,
          tool: row.tool,
          repos: JSON.parse(row.repos_json) as string[],
          allowed: row.allowed === 1,
          durationMs: row.duration_ms,
          resultCount: row.result_count ?? undefined,
          detail: row.detail_json ? (JSON.parse(row.detail_json) as Record<string, unknown>) : undefined,
        }));
      } catch {
        // fall through to in-memory ring buffer
      }
    }
    return this.recent.slice(0, safeLimit);
  }

  close(): void {
    try {
      if (this.db) optimizeAndCloseSqlite(this.db);
    } catch {
      // ignore close errors
    }
  }
}
