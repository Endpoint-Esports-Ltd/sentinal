/**
 * Migration V18 — knowledge client sync (Phase 6 of the distributed
 * knowledge server plan). Adds, without changing any existing row:
 *
 * - `knowledge_outbox_binding` — per outbox row, the server url, principal
 *   scope and project (key, id, namespace) it was queued for; re-checked at
 *   drain time (security carry-over). Deleted with its row by a trigger.
 * - `knowledge_dead_letter` — queued writes whose binding no longer holds;
 *   never auto-deleted or auto-requeued.
 * - `knowledge_spec_sync` — per principal scope and spec, the snapshot hash
 *   and event watermark last acknowledged by the server.
 * - `knowledge_notification_mirror` — server notifications mirrored into the
 *   local `notifications` table (remote id → local id, read pushed).
 *
 * The first two follow the outbox: `ensureOutboxSyncTables` also applies
 * them to a separate `<SENTINAL_KNOWLEDGE_OUTBOX_DIR>/outbox.db`, like V17's
 * `ensureOutboxTable`.
 *
 * Runs in ONE transaction; 18 is recorded only after verification.
 * ⛔ Never throws out of the MemoryStore constructor.
 */
import type { Database } from "bun:sqlite";
import { hasSqliteObject } from "./migration-helpers.js";

export const V18_OUTBOX_TABLES = [
  "knowledge_outbox_binding",
  "knowledge_dead_letter",
] as const;

export const V18_TABLES = [
  ...V18_OUTBOX_TABLES,
  "knowledge_spec_sync",
  "knowledge_notification_mirror",
] as const;

/** Binding + dead-letter DDL, for the memory DB or a separate outbox DB. */
export function ensureOutboxSyncTables(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_outbox_binding (
    outbox_id INTEGER PRIMARY KEY,
    url TEXT NOT NULL,
    scope TEXT NOT NULL,
    project_key TEXT,
    project_id TEXT NOT NULL,
    namespace TEXT
  )`);
  db.run(`CREATE TRIGGER IF NOT EXISTS trg_outbox_binding_delete
    AFTER DELETE ON outbox BEGIN
      DELETE FROM knowledge_outbox_binding WHERE outbox_id = OLD.id;
    END`);
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_dead_letter (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    route TEXT NOT NULL,
    project_key TEXT,
    project_id TEXT NOT NULL,
    namespace TEXT,
    kind TEXT NOT NULL,
    uid TEXT,
    target_remote_id INTEGER,
    payload TEXT NOT NULL,
    local_id INTEGER,
    url TEXT,
    scope TEXT,
    reason TEXT NOT NULL,
    queued_at INTEGER NOT NULL,
    moved_at INTEGER NOT NULL
  )`);
  db.run(`CREATE INDEX IF NOT EXISTS idx_dead_letter_uid
    ON knowledge_dead_letter(route, uid) WHERE uid IS NOT NULL`);
}

function createTables(db: Database): void {
  ensureOutboxSyncTables(db);
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_spec_sync (
    scope TEXT NOT NULL,
    spec_key TEXT NOT NULL,
    route TEXT NOT NULL,
    project_id TEXT NOT NULL,
    slug TEXT NOT NULL,
    snapshot_hash TEXT,
    event_watermark INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (scope, spec_key)
  )`);
  db.run(`CREATE TABLE IF NOT EXISTS knowledge_notification_mirror (
    scope TEXT NOT NULL,
    remote_id INTEGER NOT NULL,
    local_id INTEGER NOT NULL,
    project_key TEXT NOT NULL,
    read_pushed INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (scope, remote_id)
  )`);
}

export function migrateV18(db: Database): void {
  // Guard: V17's outbox not there yet → do NOT record, retry later.
  if (!hasSqliteObject(db, "table", "outbox")) return;
  try {
    db.transaction(() => {
      createTables(db);
      for (const t of V18_TABLES) {
        if (!hasSqliteObject(db, "table", t)) throw new Error(`${t} missing`);
      }
      db.run("INSERT OR REPLACE INTO schema_version (version) VALUES (18)");
    })();
  } catch (err) {
    console.error(
      `[sentinal] migration V18 (knowledge sync) rolled back: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
