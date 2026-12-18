/**
 * Migration V16 — retrieval schema (Phase 10 of the distributed knowledge
 * server plan). Adds, without changing any existing row or the v1 FTS index:
 *
 * - `observations` columns: `valid_from` (backfilled = `timestamp`),
 *   `invalidated_at`, `superseded_by`, `citations` (`'[]'`), `last_used_at`,
 *   `use_count` (0), `idents` (identifier tokens, backfilled). All times are
 *   epoch milliseconds, like `timestamp`.
 * - `observations_fts_v2(title, content, files, tags, idents)`, porter
 *   unicode61 — a regular (content-storing) FTS5 table keyed by
 *   `rowid = observations.id`, kept in sync by triggers. Not external content
 *   (FTS5 reads external columns by name: `files` ≠ `file_paths`), not
 *   `contentless_delete` (needs SQLite ≥ 3.43).
 * - `observation_entities` (cascade-deleted) and `observation_vector_meta`.
 *
 * ⛔ Triggers fire only on indexed columns: `observations_au` is recreated as
 * `AFTER UPDATE OF title, content, tags`, the v2 one lists its columns too, so
 * usage / supersession / invalidation writes never rewrite an FTS row.
 *
 * Idempotent and safe to resume: every step checks or rebuilds (the v2 index
 * is emptied and refilled with its triggers dropped, entities use INSERT OR
 * IGNORE). Runs in ONE transaction; 16 is recorded only after verification.
 * ⛔ Never throws out of the MemoryStore constructor: a failure rolls back,
 * is logged, and the next start retries.
 */

import type { Database } from "bun:sqlite";
import { extractEntities } from "../retrieval/entities.js";
import { identifierTokens } from "../retrieval/identifiers.js";
import { hasColumn, hasSqliteObject } from "./migration-helpers.js";

const NEW_COLUMNS: ReadonlyArray<readonly [string, string]> = [
  ["valid_from", "INTEGER"],
  ["invalidated_at", "INTEGER"],
  ["superseded_by", "INTEGER"],
  ["citations", "TEXT DEFAULT '[]'"],
  ["last_used_at", "INTEGER"],
  ["use_count", "INTEGER NOT NULL DEFAULT 0"],
  ["idents", "TEXT NOT NULL DEFAULT ''"],
];

const V2_TRIGGERS = [
  "observations_v2_ai",
  "observations_v2_ad",
  "observations_v2_au",
];

const V2_INSERT = `INSERT INTO observations_fts_v2 (rowid, title, content, files, tags, idents)
      VALUES (new.id, new.title, new.content, new.file_paths, new.tags, new.idents)`;

interface Row {
  id: number;
  title: string;
  content: string;
  file_paths: string | null;
}

function parsePaths(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    return Array.isArray(v)
      ? v.filter((p): p is string => typeof p === "string")
      : [];
  } catch {
    return [];
  }
}

/** Identifier tokens stored in `observations.idents` (space-joined). */
export function observationIdents(
  title: string,
  content: string,
  filePaths: readonly string[],
): string {
  return identifierTokens(`${title}\n${content}\n${filePaths.join(" ")}`).join(
    " ",
  );
}

function columnsOf(db: Database, table: string): string[] {
  return (
    db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]
  ).map((c) => c.name);
}

function createTables(db: Database): void {
  db.run(`CREATE TABLE IF NOT EXISTS observation_entities (
    observation_id INTEGER NOT NULL REFERENCES observations(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,
    value TEXT NOT NULL,
    PRIMARY KEY (observation_id, kind, value)
  ) WITHOUT ROWID`);
  db.run(
    "CREATE INDEX IF NOT EXISTS idx_obs_entities_kind_value ON observation_entities(kind, value)",
  );
  db.run(`CREATE TABLE IF NOT EXISTS observation_vector_meta (
    observation_id INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    chunks INTEGER NOT NULL,
    embedded_at INTEGER NOT NULL,
    PRIMARY KEY (observation_id, model_id)
  )`);
}

/** v1 update trigger, narrowed to the columns the v1 index holds. */
function narrowV1Trigger(db: Database): void {
  db.run("DROP TRIGGER IF EXISTS observations_au");
  db.run(`CREATE TRIGGER observations_au AFTER UPDATE OF title, content, tags ON observations BEGIN
      INSERT INTO observations_fts(observations_fts, rowid, title, content, tags)
      VALUES ('delete', old.id, old.title, old.content, old.tags);
      INSERT INTO observations_fts(rowid, title, content, tags)
      VALUES (new.id, new.title, new.content, new.tags);
    END`);
}

function backfillIdents(db: Database, rows: Row[]): void {
  const upd = db.prepare("UPDATE observations SET idents = ? WHERE id = ?");
  for (const r of rows) {
    const idents = observationIdents(
      r.title,
      r.content,
      parsePaths(r.file_paths),
    );
    if (idents) upd.run(idents, r.id);
  }
}

function rebuildV2Index(db: Database): void {
  for (const t of V2_TRIGGERS) db.run(`DROP TRIGGER IF EXISTS ${t}`);
  db.run(`CREATE VIRTUAL TABLE IF NOT EXISTS observations_fts_v2 USING fts5(
    title, content, files, tags, idents, tokenize='porter unicode61'
  )`);
  db.run("DELETE FROM observations_fts_v2");
  db.run(`INSERT INTO observations_fts_v2 (rowid, title, content, files, tags, idents)
    SELECT id, title, content, file_paths, tags, idents FROM observations`);
  db.run(`CREATE TRIGGER observations_v2_ai AFTER INSERT ON observations BEGIN
      ${V2_INSERT};
    END`);
  db.run(`CREATE TRIGGER observations_v2_ad AFTER DELETE ON observations BEGIN
      DELETE FROM observations_fts_v2 WHERE rowid = old.id;
    END`);
  db.run(`CREATE TRIGGER observations_v2_au
    AFTER UPDATE OF title, content, file_paths, tags, idents ON observations BEGIN
      DELETE FROM observations_fts_v2 WHERE rowid = old.id;
      ${V2_INSERT};
    END`);
}

function backfillEntities(db: Database, rows: Row[]): void {
  const ins = db.prepare(
    "INSERT OR IGNORE INTO observation_entities (observation_id, kind, value) VALUES (?, ?, ?)",
  );
  for (const r of rows) {
    const ents = extractEntities({
      title: r.title,
      content: r.content,
      filePaths: parsePaths(r.file_paths),
    });
    for (const e of ents) ins.run(r.id, e.kind, e.value);
  }
}

function verify(db: Database): void {
  for (const [name] of NEW_COLUMNS) {
    if (!hasColumn(db, "observations", name)) {
      throw new Error(`observations.${name} missing`);
    }
  }
  const expect = (table: string, want: string[]) => {
    const got = columnsOf(db, table).sort().join(",");
    if (got !== [...want].sort().join(",")) {
      throw new Error(
        `${table} has columns [${got}], expected [${want.join(",")}]`,
      );
    }
  };
  expect("observation_entities", ["observation_id", "kind", "value"]);
  expect("observation_vector_meta", [
    "observation_id",
    "model_id",
    "chunks",
    "embedded_at",
  ]);
  for (const t of [...V2_TRIGGERS, "observations_au"]) {
    if (!hasSqliteObject(db, "trigger", t))
      throw new Error(`trigger ${t} missing`);
  }
  const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
  const obs = count("SELECT COUNT(*) AS n FROM observations");
  const v2 = count("SELECT COUNT(*) AS n FROM observations_fts_v2");
  if (obs !== v2)
    throw new Error(`v2 FTS holds ${v2} rows for ${obs} observations`);
}

export function migrateV16(db: Database): void {
  // Guard: no observations table yet → do NOT record, retry on a later start.
  if (!hasSqliteObject(db, "table", "observations")) return;

  try {
    db.transaction(() => {
      for (const [name, type] of NEW_COLUMNS) {
        if (!hasColumn(db, "observations", name)) {
          db.run(`ALTER TABLE observations ADD COLUMN ${name} ${type}`);
        }
      }
      createTables(db);
      // Narrow the v1 trigger BEFORE the backfill UPDATEs, so they do not
      // rewrite every v1 FTS row.
      narrowV1Trigger(db);
      db.run(
        "UPDATE observations SET valid_from = timestamp WHERE valid_from IS NULL",
      );
      const rows = db
        .prepare("SELECT id, title, content, file_paths FROM observations")
        .all() as Row[];
      backfillIdents(db, rows);
      // The index is filled AFTER idents, with its triggers absent, so no row
      // is indexed twice.
      rebuildV2Index(db);
      backfillEntities(db, rows);
      verify(db);
      db.run("INSERT OR REPLACE INTO schema_version (version) VALUES (16)");
    })();
  } catch (err) {
    console.error(
      `[sentinal] migration V16 (retrieval schema) rolled back: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}
