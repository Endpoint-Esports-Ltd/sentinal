/**
 * Migration V17 — knowledge client (Phase 5 of the distributed knowledge
 * server plan, D2/D10/D11). Adds, without changing any existing row:
 *
 * - `observations.visibility` (NULL = the default applies at send time),
 *   `observations.remote_id` (the server's id once sent) and
 *   `observations.uid` (the client UUIDv7, the server's idempotency key),
 *   with a partial unique index on `uid`.
 * - `outbox` — writes that failed to reach the server, drained later.
 * - `knowledge_sync_state` — per routed project, the watermark above which
 *   direct-store rows are swept into the outbox.
 * - `knowledge_cache` — cached remote responses (session context + ETag).
 * - `remote_observations` — cached remote rows, scoped by
 *   `(server url, principal)`.
 * - `knowledge_handles` — stable ids ≥ `HANDLE_BASE` handed to callers for
 *   routed rows, so a bare id can never reach the wrong row.
 *
 * Local mode (no server) only gains empty tables and NULL columns. The new
 * columns are not FTS-indexed, so V16's column-listed triggers never fire on
 * their updates.
 *
 * Runs in ONE transaction; 17 is recorded only after verification.
 * ⛔ Never throws out of the MemoryStore constructor.
 */

import type { Database } from "bun:sqlite";
import { hasColumn, hasSqliteObject } from "./migration-helpers.js";

/** First handle id. Local autoincrement ids stay far below it. */
export const HANDLE_BASE = 2 ** 40;

export const V17_TABLES = [
  "outbox",
  "knowledge_sync_state",
  "knowledge_cache",
  "remote_observations",
  "knowledge_handles",
] as const;

const NEW_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["visibility", "TEXT"],
  ["remote_id", "INTEGER"],
  ["uid", "TEXT"],
];

/** The outbox DDL — also used for `<SENTINAL_KNOWLEDGE_OUTBOX_DIR>/outbox.db`. */
export function ensureOutboxTable(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    route TEXT NOT NULL,
    project_id TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('create', 'patch', 'delete')),
    uid TEXT,
    target_remote_id INTEGER,
    payload TEXT NOT NULL,
    local_id INTEGER,
    attempts INTEGER NOT NULL DEFAULT 0,
    next_attempt_at INTEGER NOT NULL,
    last_error TEXT,
    created_at INTEGER NOT NULL,
    CHECK (uid IS NOT NULL OR target_remote_id IS NOT NULL)
  )`);
  db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_outbox_target
    ON outbox(route, kind, COALESCE(uid, ''), COALESCE(target_remote_id, 0))`);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_outbox_due ON outbox(next_attempt_at)",
  );
}

function createTables(db: Database): void {
  ensureOutboxTable(db);
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_sync_state (
    project_path TEXT NOT NULL,
    route TEXT NOT NULL,
    project_id TEXT NOT NULL,
    watermark_id INTEGER NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (project_path, route)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_cache (
    key TEXT PRIMARY KEY,
    scope TEXT NOT NULL,
    project_id TEXT NOT NULL,
    etag TEXT,
    body TEXT NOT NULL,
    fetched_at INTEGER NOT NULL
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS remote_observations (
    scope TEXT NOT NULL,
    remote_id INTEGER NOT NULL,
    project_id TEXT NOT NULL,
    uid TEXT,
    type TEXT,
    title TEXT,
    author TEXT,
    visibility TEXT,
    timestamp INTEGER,
    file_paths TEXT,
    content TEXT,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY (scope, remote_id)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_handles (
    handle INTEGER PRIMARY KEY,
    scope TEXT NOT NULL,
    route TEXT NOT NULL,
    project_id TEXT NOT NULL,
    remote_id INTEGER,
    uid TEXT,
    local_id INTEGER,
    shared INTEGER NOT NULL DEFAULT 0,
    UNIQUE (scope, remote_id),
    UNIQUE (scope, uid)
  )`);
}

function verify(db: Database): void {
  for (const [name] of NEW_COLUMNS) {
    if (!hasColumn(db, "observations", name)) {
      throw new Error(`observations.${name} missing`);
    }
  }
  for (const t of V17_TABLES) {
    if (!hasSqliteObject(db, "table", t)) throw new Error(`${t} missing`);
  }
}

export function migrateV17(db: Database): void {
  // Guard: no observations table yet → do NOT record, retry on a later start.
  if (!hasSqliteObject(db, "table", "observations")) return;

  try {
    db.transaction(() => {
      for (const [name, type] of NEW_COLUMNS) {
        if (!hasColumn(db, "observations", name)) {
          db.run(`ALTER TABLE observations ADD COLUMN ${name} ${type}`);
        }
      }
      db.run(`CREATE UNIQUE INDEX IF NOT EXISTS idx_observations_uid
        ON observations(uid) WHERE uid IS NOT NULL`);
      db.run(`CREATE INDEX IF NOT EXISTS idx_observations_remote_id
        ON observations(remote_id) WHERE remote_id IS NOT NULL`);
      createTables(db);
      verify(db);
      db.run("INSERT OR REPLACE INTO schema_version (version) VALUES (17)");
    })();
  } catch (err) {
    console.error(
      `[sentinal] migration V17 (knowledge client) rolled back: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
