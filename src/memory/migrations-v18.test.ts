/**
 * Migration V18 — knowledge client sync tables (Phase 6). Driven through the
 * real `runMigrations` on DBs opened by explicit temp path — never the
 * user's memory.db.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { copyFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import { runMigrations } from "./migrations.js";
import { hasSqliteObject } from "./migration-helpers.js";
import { ensureOutboxTable } from "./migrations-v17.js";
import {
  V18_OUTBOX_TABLES,
  V18_TABLES,
  ensureOutboxSyncTables,
  migrateV18,
} from "./migrations-v18.js";
import { DB_CONSTANTS } from "./types.js";

let tmpDir = "";
const dbs: Database[] = [];

afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = "";
});

function openDb(name = "test.db"): { d: Database; dbPath: string } {
  if (!tmpDir) tmpDir = realpathSync(makeTmpDir());
  const dbPath = join(tmpDir, name);
  const d = new Database(dbPath, { create: true });
  dbs.push(d);
  return { d, dbPath };
}

const versions = (d: Database) =>
  (
    d.prepare("SELECT version FROM schema_version").all() as Array<{
      version: number;
    }>
  ).map((r) => r.version);

describe("migration V18", () => {
  it("should be the current schema version", () => {
    expect(DB_CONSTANTS.SCHEMA_VERSION).toBe(18);
  });

  it("should create every sync table on a fresh DB", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    expect(versions(d)).toContain(18);
    for (const t of V18_TABLES) {
      expect(hasSqliteObject(d, "table", t)).toBe(true);
    }
  });

  it("should leave a V17 DB's rows unchanged and be a no-op when re-run", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    d.prepare(
      `INSERT INTO observations (session_id, project_path, timestamp, type, title, content, file_paths, tags, metadata)
       VALUES ('s', '/p', 1, 'decision', 't', 'c', '[]', '[]', '{}')`,
    ).run();
    d.run(
      `INSERT INTO outbox (route, project_id, kind, uid, payload, next_attempt_at, created_at)
       VALUES ('r', 'p', 'create', 'u1', '{}', 1, 1)`,
    );
    // Simulate a V17 DB copy under $TMPDIR.
    d.run("DELETE FROM schema_version WHERE version = 18");
    for (const t of V18_TABLES) d.run(`DROP TABLE IF EXISTS ${t}`);
    d.close();
    dbs.pop();
    const copy = join(tmpDir, "copy.db");
    copyFileSync(dbPath, copy);
    const c = new Database(copy);
    dbs.push(c);
    const before = c.prepare("SELECT * FROM observations").all();
    migrateV18(c);
    migrateV18(c);
    expect(versions(c).filter((v) => v === 18)).toHaveLength(1);
    expect(c.prepare("SELECT * FROM observations").all()).toEqual(before);
    expect(
      (c.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n,
    ).toBe(1);
  });

  it("should not record 18 when the V17 outbox is missing", () => {
    const { d } = openDb();
    d.run("CREATE TABLE schema_version (version INTEGER PRIMARY KEY)");
    migrateV18(d);
    expect(versions(d)).not.toContain(18);
  });

  it("should apply the outbox DDL to a separate outbox DB, deleting bindings with their row", () => {
    const { d } = openDb("outbox.db");
    ensureOutboxTable(d);
    ensureOutboxSyncTables(d);
    ensureOutboxSyncTables(d);
    for (const t of V18_OUTBOX_TABLES) {
      expect(hasSqliteObject(d, "table", t)).toBe(true);
    }
    d.run(
      `INSERT INTO outbox (route, project_id, kind, uid, payload, next_attempt_at, created_at)
       VALUES ('r', 'p', 'create', 'u1', '{}', 1, 1)`,
    );
    d.run(
      `INSERT INTO knowledge_outbox_binding (outbox_id, url, scope, project_key, project_id, namespace)
       VALUES (1, 'u', 's', '/k', 'p', NULL)`,
    );
    d.run("DELETE FROM outbox WHERE id = 1");
    expect(
      (
        d
          .prepare("SELECT COUNT(*) AS n FROM knowledge_outbox_binding")
          .get() as { n: number }
      ).n,
    ).toBe(0);
  });
});
