/**
 * Migration V17 — knowledge client tables (Phase 5 of the distributed
 * knowledge server plan). Driven through the real `runMigrations` on DBs
 * opened by explicit temp path — never the user's memory.db.
 */

import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import { runMigrations } from "./migrations.js";
import { hasColumn, hasSqliteObject } from "./migration-helpers.js";
import {
  HANDLE_BASE,
  V17_TABLES,
  ensureOutboxTable,
  migrateV17,
} from "./migrations-v17.js";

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
  d.run("PRAGMA foreign_keys = ON");
  dbs.push(d);
  return { d, dbPath };
}

const versions = (d: Database) =>
  (
    d.prepare("SELECT version FROM schema_version").all() as Array<{
      version: number;
    }>
  ).map((r) => r.version);

function insertObs(d: Database, title: string): number {
  d.prepare(
    `INSERT INTO observations (session_id, project_path, timestamp, type, title, content, file_paths, tags, metadata)
     VALUES ('s', '/p', 1, 'decision', ?, 'c', '[]', '[]', '{}')`,
  ).run(title);
  return (d.prepare("SELECT last_insert_rowid() AS id").get() as { id: number })
    .id;
}

describe("migration V17", () => {
  it("should create every client table and the nullable columns on a fresh DB", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    expect(versions(d)).toContain(17);
    for (const t of V17_TABLES) {
      expect(hasSqliteObject(d, "table", t)).toBe(true);
    }
    for (const c of ["visibility", "remote_id", "uid"]) {
      expect(hasColumn(d, "observations", c)).toBe(true);
    }
  });

  it("should leave existing rows unchanged with NULL new columns when applied to a V16 DB", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    // Simulate a V16 DB: drop the V17 record and objects, then re-apply.
    d.run("DELETE FROM schema_version WHERE version = 17");
    for (const t of V17_TABLES) d.run(`DROP TABLE IF EXISTS ${t}`);
    const id = insertObs(d, "before v17");
    const before = d.prepare("SELECT * FROM observations WHERE id = ?").get(id);
    migrateV17(d);
    expect(versions(d)).toContain(17);
    const after = d
      .prepare("SELECT * FROM observations WHERE id = ?")
      .get(id) as Record<string, unknown>;
    expect(after).toEqual(before as Record<string, unknown>);
    expect(after.visibility ?? null).toBeNull();
    expect(after.remote_id ?? null).toBeNull();
    expect(after.uid ?? null).toBeNull();
  });

  it("should be a no-op when re-run", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    migrateV17(d);
    migrateV17(d);
    expect(versions(d).filter((v) => v === 17)).toHaveLength(1);
  });

  it("should enforce one uid per observation but allow many NULL uids", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    const a = insertObs(d, "a");
    const b = insertObs(d, "b");
    insertObs(d, "c");
    d.prepare("UPDATE observations SET uid = 'u1' WHERE id = ?").run(a);
    expect(() =>
      d.prepare("UPDATE observations SET uid = 'u1' WHERE id = ?").run(b),
    ).toThrow();
  });

  it("should reject an outbox row with neither uid nor target and dedupe one create per uid", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    const ins = d.prepare(
      `INSERT INTO outbox (route, project_id, kind, uid, target_remote_id, payload, next_attempt_at, created_at)
       VALUES ('r', 'p', ?, ?, ?, '{}', 0, 0)`,
    );
    expect(() => ins.run("create", null, null)).toThrow();
    ins.run("create", "u1", null);
    expect(() => ins.run("create", "u1", null)).toThrow();
    ins.run("patch", "u1", null);
    ins.run("patch", null, 7);
    expect(() => ins.run("patch", null, 7)).toThrow();
    expect(() => ins.run("bogus", "u2", null)).toThrow();
  });

  it("should create the outbox table in a separate DB with ensureOutboxTable", () => {
    const { d } = openDb("outbox.db");
    ensureOutboxTable(d);
    ensureOutboxTable(d);
    expect(hasSqliteObject(d, "table", "outbox")).toBe(true);
  });

  it("should export a handle base well above any local id", () => {
    expect(HANDLE_BASE).toBe(2 ** 40);
    expect(Number.isSafeInteger(HANDLE_BASE * 2)).toBe(true);
  });

  it("should not record 17 when the observations table is missing", () => {
    const { d } = openDb();
    d.run("CREATE TABLE schema_version (version INTEGER PRIMARY KEY)");
    migrateV17(d);
    expect(versions(d)).not.toContain(17);
  });
});
