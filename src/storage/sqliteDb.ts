import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Opens a WAL-mode SQLite database using Node 22's built-in `node:sqlite`
 * (zero native C++ addon compilation required).
 *
 * WAL mode + busy_timeout enables concurrent read queries from the MCP API server
 * while background workers or CI SCIP uploads perform atomic batch writes.
 */
export function openWalSqlite(dbPath: string): DatabaseSync {
  const resolved = path.resolve(dbPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const db = new DatabaseSync(resolved);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA temp_store = MEMORY;
    PRAGMA cache_size = -65536;
    PRAGMA mmap_size = 268435456;
    PRAGMA wal_autocheckpoint = 2000;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;
  `);
  return db;
}

/**
 * Reclaims WAL log space after large batch imports (e.g. daily SCIP overwrite).
 * Never throws if another reader briefly holds a snapshot.
 */
export function checkpointWal(
  db: DatabaseSync,
  mode: "PASSIVE" | "TRUNCATE" = "TRUNCATE"
): void {
  try {
    db.exec(`PRAGMA wal_checkpoint(${mode});`);
  } catch {
    // non-fatal under concurrent read load
  }
}

/**
 * Runs SQLite query-planner statistics optimization before cleanly closing the handle.
 */
export function optimizeAndCloseSqlite(db: DatabaseSync): void {
  try {
    db.exec("PRAGMA optimize;");
  } catch {
    // ignore
  }
  db.close();
}

/**
 * Runs a synchronous SQLite write block inside a single IMMEDIATE transaction.
 */
export function runInTransaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = fn();
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // ignore rollback errors
    }
    throw err;
  }
}
