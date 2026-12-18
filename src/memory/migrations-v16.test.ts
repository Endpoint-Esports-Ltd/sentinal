/**
 * Migration V16 — retrieval schema (Phase 10 Task 4).
 *
 * Driven through the REAL `runMigrations`, like V15's tests: a fresh DB, and
 * a DB migrated to exactly V15 that already holds observations.
 */

import { describe, it, expect, afterEach, spyOn } from "bun:test";
import { Database } from "bun:sqlite";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import { runMigrations } from "./migrations.js";
import {
  migrateV1,
  migrateV2,
  migrateV3,
  migrateV4,
  migrateV5,
  migrateV6,
  migrateV7,
  migrateV8,
  migrateV9,
  migrateV10,
} from "./migrations-legacy.js";
import { migrateV11 } from "./migrations-v11.js";
import { migrateV12 } from "./migrations-v12.js";
import { migrateV13 } from "./migrations-v13.js";
import { migrateV14 } from "./migrations-v14.js";
import { migrateV15 } from "./migrations-v15.js";
import { migrateV16 } from "./migrations-v16.js";
import { DB_CONSTANTS } from "./types.js";

let tmpDir = "";
let db: Database | undefined;

afterEach(() => {
  db?.close();
  db = undefined;
  if (tmpDir) rmSync(tmpDir, { recursive: true, force: true });
  tmpDir = "";
});

function openDb(): { d: Database; dbPath: string } {
  tmpDir = realpathSync(makeTmpDir());
  const dbPath = join(tmpDir, "test.db");
  const d = new Database(dbPath, { create: true });
  d.run("PRAGMA foreign_keys = ON");
  db = d;
  return { d, dbPath };
}

const versions = (d: Database): number[] =>
  (
    d.prepare("SELECT version FROM schema_version ORDER BY version").all() as {
      version: number;
    }[]
  ).map((r) => r.version);

/** A DB migrated to exactly V15 — the shape every user has before V16. */
function v15Db(): { d: Database; dbPath: string } {
  const { d, dbPath } = openDb();
  d.run(
    "CREATE TABLE IF NOT EXISTS schema_version (version INTEGER PRIMARY KEY)",
  );
  for (const step of [
    migrateV1,
    migrateV2,
    migrateV3,
    migrateV4,
    migrateV5,
    migrateV6,
    migrateV7,
    migrateV8,
    migrateV9,
    migrateV10,
    migrateV11,
    migrateV12,
  ]) {
    step(d);
  }
  migrateV13(d, null);
  migrateV14(d);
  migrateV15(d);
  return { d, dbPath };
}

function insertObs(
  d: Database,
  title: string,
  content: string,
  filePaths: string[] = [],
  timestamp = 1_700_000_000_000,
): number {
  d.run(
    `INSERT INTO observations (session_id, project_path, timestamp, type, title, content, file_paths, tags, metadata)
     VALUES ('s', '/p', ?, 'decision', ?, ?, ?, '["billing"]', '{}')`,
    [timestamp, title, content, JSON.stringify(filePaths)],
  );
  return (d.prepare("SELECT last_insert_rowid() AS id").get() as { id: number })
    .id;
}

const v2Match = (d: Database, q: string): number[] =>
  (
    d
      .prepare(
        "SELECT rowid FROM observations_fts_v2 WHERE observations_fts_v2 MATCH ? ORDER BY rowid",
      )
      .all(q) as { rowid: number }[]
  ).map((r) => r.rowid);

const v1Match = (d: Database, q: string): number[] =>
  (
    d
      .prepare(
        "SELECT rowid FROM observations_fts WHERE observations_fts MATCH ? ORDER BY rowid",
      )
      .all(q) as { rowid: number }[]
  ).map((r) => r.rowid);

const cols = (d: Database, t: string): Set<string> =>
  new Set(
    (d.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map(
      (c) => c.name,
    ),
  );

/** Total token instances in an FTS table (fts5vocab 'instance'-free count). */
function vocabCount(d: Database, table: string): number {
  d.run(
    `CREATE VIRTUAL TABLE IF NOT EXISTS temp.${table}_vocab USING fts5vocab(main, ${table}, 'row')`,
  );
  return (
    d.prepare(`SELECT SUM(cnt) AS n FROM temp.${table}_vocab`).get() as {
      n: number | null;
    }
  ).n!;
}

describe("migrateV16 via runMigrations", () => {
  it("SCHEMA_VERSION is 16", () => {
    expect(DB_CONSTANTS.SCHEMA_VERSION).toBeGreaterThanOrEqual(16);
  });

  it("a fresh DB reaches V16 with the retrieval schema", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    expect(versions(d)).toContain(16);
    const c = cols(d, "observations");
    for (const name of [
      "valid_from",
      "invalidated_at",
      "superseded_by",
      "citations",
      "last_used_at",
      "use_count",
      "idents",
    ]) {
      expect(c.has(name)).toBe(true);
    }
    expect(cols(d, "observation_entities")).toEqual(
      new Set(["observation_id", "kind", "value"]),
    );
    expect(cols(d, "observation_vector_meta")).toEqual(
      new Set(["observation_id", "model_id", "chunks", "embedded_at"]),
    );
  });

  it("a V15 DB with rows reaches V16; rows and the v1 FTS are unchanged; backfills run", () => {
    const { d, dbPath } = v15Db();
    expect(versions(d)).not.toContain(16);
    expect(cols(d, "observations").has("idents")).toBe(false);
    const a = insertObs(
      d,
      "Ledger sync",
      "reconcileLedgerBatch walks a cursor",
      ["svc/ledger/sync.ts"],
      1_700_000_000_123,
    );
    const b = insertObs(d, "Invoices", "grouped per tenant");
    const before = d.prepare("SELECT * FROM observations ORDER BY id").all();
    const v1Before = v1Match(d, "cursor");

    runMigrations(d, dbPath);

    expect(versions(d)).toContain(16);
    const after = d
      .prepare(
        "SELECT id, session_id, project_path, timestamp, type, title, content, file_paths, tags, metadata, quality_score FROM observations ORDER BY id",
      )
      .all();
    expect(after).toEqual(
      (before as Record<string, unknown>[]).map((r) => {
        const {
          id,
          session_id,
          project_path,
          timestamp,
          type,
          title,
          content,
          file_paths,
          tags,
          metadata,
          quality_score,
        } = r;
        return {
          id,
          session_id,
          project_path,
          timestamp,
          type,
          title,
          content,
          file_paths,
          tags,
          metadata,
          quality_score,
        };
      }),
    );
    expect(v1Match(d, "cursor")).toEqual(v1Before);

    const row = d
      .prepare(
        "SELECT valid_from, use_count, citations, idents FROM observations WHERE id = ?",
      )
      .get(a) as {
      valid_from: number;
      use_count: number;
      citations: string;
      idents: string;
    };
    expect(row.valid_from).toBe(1_700_000_000_123);
    expect(row.use_count).toBe(0);
    expect(row.citations).toBe("[]");
    expect(row.idents.split(" ")).toContain("ledger");
    expect(row.idents.split(" ")).toContain("reconcileledgerbatch");

    // v2 FTS finds the camelCase part only through idents.
    expect(v2Match(d, "ledger")).toEqual([a]);
    expect(v2Match(d, "batch")).toEqual([a]);
    expect(v2Match(d, "tenant")).toEqual([b]);
    // porter stemming
    expect(v2Match(d, "walking")).toEqual([a]);

    const ents = d
      .prepare(
        "SELECT kind, value FROM observation_entities WHERE observation_id = ? ORDER BY kind, value",
      )
      .all(a) as { kind: string; value: string }[];
    expect(ents).toContainEqual({ kind: "file", value: "svc/ledger/sync.ts" });
    expect(ents).toContainEqual({
      kind: "symbol",
      value: "reconcileLedgerBatch",
    });
    expect(d.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(
      (d.prepare("PRAGMA quick_check").get() as { quick_check: string })
        .quick_check,
    ).toBe("ok");
  });

  it("v2 FTS stays in sync on insert, update and delete", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    const id = insertObs(d, "Thumbs", "renderThumbnailSizes on upload");
    // Writers set idents; the trigger indexes what is stored.
    d.run("UPDATE observations SET idents = ? WHERE id = ?", [
      "renderthumbnailsizes render thumbnail sizes",
      id,
    ]);
    expect(v2Match(d, "thumbnail")).toEqual([id]);
    d.run("UPDATE observations SET content = 'retired' WHERE id = ?", [id]);
    expect(v2Match(d, "upload")).toEqual([]);
    expect(v2Match(d, "retired")).toEqual([id]);
    expect(v1Match(d, "retired")).toEqual([id]);
    d.run("DELETE FROM observations WHERE id = ?", [id]);
    expect(v2Match(d, "retired")).toEqual([]);
    expect(v1Match(d, "retired")).toEqual([]);
  });

  it("usage / supersession / invalidation writes never touch either FTS index", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    const a = insertObs(d, "Ledger", "cursor based sync");
    const b = insertObs(d, "Ledger v2", "keyset based sync");
    const v1 = vocabCount(d, "observations_fts");
    const v2 = vocabCount(d, "observations_fts_v2");
    const changesBefore = d.prepare("SELECT total_changes() AS n").get() as {
      n: number;
    };
    d.run(
      "UPDATE observations SET use_count = use_count + 1, last_used_at = 5 WHERE id = ?",
      [a],
    );
    const changesAfter = d.prepare("SELECT total_changes() AS n").get() as {
      n: number;
    };
    // Only the row itself changed — no trigger rewrote an FTS row.
    expect(changesAfter.n - changesBefore.n).toBe(1);
    d.run(
      "UPDATE observations SET superseded_by = ?, invalidated_at = 9 WHERE id = ?",
      [b, a],
    );
    expect(vocabCount(d, "observations_fts")).toBe(v1);
    expect(vocabCount(d, "observations_fts_v2")).toBe(v2);
    expect(v1Match(d, "cursor")).toEqual([a]);
    expect(v2Match(d, "cursor")).toEqual([a]);
  });

  it("deleting an observation cascades to its entities", () => {
    const { d, dbPath } = openDb();
    runMigrations(d, dbPath);
    const id = insertObs(d, "x", "y");
    d.run(
      "INSERT INTO observation_entities (observation_id, kind, value) VALUES (?, 'symbol', 'fooBar')",
      [id],
    );
    d.run("DELETE FROM observations WHERE id = ?", [id]);
    expect(
      d.prepare("SELECT COUNT(*) AS n FROM observation_entities").get(),
    ).toEqual({ n: 0 });
  });

  it("is idempotent: running V16 again changes nothing and does not double-index", () => {
    const { d, dbPath } = v15Db();
    const id = insertObs(d, "Ledger", "reconcileLedgerBatch");
    runMigrations(d, dbPath);
    d.run("DELETE FROM schema_version WHERE version = 16");
    migrateV16(d);
    expect(versions(d)).toContain(16);
    expect(v2Match(d, "ledger")).toEqual([id]);
    expect(
      d.prepare("SELECT COUNT(*) AS n FROM observations_fts_v2").get(),
    ).toEqual({ n: 1 });
    expect(
      (
        d
          .prepare(
            "SELECT COUNT(*) AS n FROM observation_entities WHERE observation_id = ?",
          )
          .get(id) as { n: number }
      ).n,
    ).toBeGreaterThan(0);
  });

  it("a failing step rolls back, logs, and leaves 16 unrecorded", () => {
    const { d, dbPath } = v15Db();
    insertObs(d, "Ledger", "reconcileLedgerBatch");
    // A pre-existing table with the right name but the wrong shape makes
    // the verification fail.
    d.run("CREATE TABLE observation_vector_meta (oops TEXT)");
    const err = spyOn(console, "error").mockImplementation(() => {});
    let logged: string;
    try {
      runMigrations(d, dbPath);
      logged = err.mock.calls.map((c) => String(c[0])).join("\n");
    } finally {
      err.mockRestore();
    }
    expect(logged).toContain("migration V16");
    expect(versions(d)).not.toContain(16);
    expect(cols(d, "observations").has("idents")).toBe(false);
    expect(
      d
        .prepare(
          "SELECT name FROM sqlite_master WHERE name = 'observations_fts_v2'",
        )
        .all(),
    ).toEqual([]);
  });
});
