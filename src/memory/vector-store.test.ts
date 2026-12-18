/**
 * Vector Store Tests — v2 (composed, chunked, model-tagged vectors in
 * `observation_vectors_v2`), with the REAL sqlite-vec extension (test
 * preload) and a bag-of-words fake embedder (no model download).
 * Skips gracefully if sqlite-vec is unavailable.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { bowEmbeddingService } from "./__fixtures__/bow-transformers.js";
import { EmbeddingService } from "./embeddings.js";
import { VectorStore, loadCustomSqlite } from "./vector-store.js";
import { deleteVectorRowsForObservation } from "./vector-cleanup.js";

loadCustomSqlite();

const NOW = Date.now();
const obs = (
  id: number,
  title: string,
  content: string,
  projectPath = "/p/a",
  extra: { tags?: string[]; filePaths?: string[] } = {},
) => ({
  id,
  type: "decision",
  title,
  content,
  tags: extra.tags ?? [],
  filePaths: extra.filePaths ?? [],
  projectPath,
  timestamp: NOW - id * 86_400_000,
});

let db: Database;
let embeddings: EmbeddingService;
let store: VectorStore;
let available = false;

beforeEach(async () => {
  db = new Database(":memory:");
  embeddings = bowEmbeddingService();
  await embeddings.initialize();
  store = new VectorStore(db, embeddings);
  await store.initialize();
  available = store.isAvailable();
  if (!available) {
    console.warn("sqlite-vec unavailable, skipping:", store.getInitError());
  }
});

afterEach(() => db.close());

const v2Rows = (id: number) =>
  (
    db
      .prepare(
        "SELECT rowid, model_id, project, observation_id, chunk FROM observation_vectors_v2 WHERE rowid >= ? AND rowid < ? ORDER BY rowid",
      )
      .all(id * 4, id * 4 + 4) as {
      rowid: number;
      model_id: string;
      project: string;
      observation_id: number;
      chunk: number;
    }[]
  ).map((r) => ({ ...r }));

const meta = (id: number) =>
  db
    .prepare(
      "SELECT model_id, chunks FROM observation_vector_meta WHERE observation_id = ?",
    )
    .all(id);

describe("VectorStore v2", () => {
  it("creates the v2 vec0 table and the meta table", () => {
    if (!available) return;
    const names = (
      db.prepare("SELECT name FROM sqlite_master").all() as { name: string }[]
    ).map((r) => r.name);
    expect(names).toContain("observation_vectors_v2");
    expect(names).toContain("observation_vector_meta");
    // v1 is still created so old DBs and callers are unaffected
    expect(names).toContain("observation_vectors");
  });

  it("indexes the composed text as ≤ 4 chunks, model-tagged, with a meta row", async () => {
    if (!available) return;
    const n = await store.indexObservation(
      obs(7, "Ledger sync", "cursor walk", "/p/a", {
        filePaths: ["svc/ledger.ts"],
      }),
    );
    expect(n).toBe(1);
    expect(v2Rows(7)).toEqual([
      {
        rowid: 28,
        model_id: embeddings.modelKey,
        project: "/p/a",
        observation_id: 7,
        chunk: 0,
      },
    ]);
    expect(meta(7)).toEqual([{ model_id: embeddings.modelKey, chunks: 1 }]);

    const long = Array.from({ length: 3000 }, (_, i) => `w${i}`).join(" ");
    const chunks = await store.indexObservation(obs(8, "Long", long));
    expect(chunks).toBeGreaterThan(1);
    expect(chunks).toBeLessThanOrEqual(4);
    expect(v2Rows(8).length).toBe(chunks);
  });

  it("re-indexing replaces the observation's rows (no duplicates)", async () => {
    if (!available) return;
    const long = Array.from({ length: 3000 }, (_, i) => `w${i}`).join(" ");
    await store.indexObservation(obs(3, "Long", long));
    expect(v2Rows(3).length).toBeGreaterThan(1);
    await store.indexObservation(obs(3, "Short now", "tiny"));
    expect(v2Rows(3).length).toBe(1);
    expect(meta(3)).toEqual([{ model_id: embeddings.modelKey, chunks: 1 }]);
  });

  it("keeps the old positional signature working", async () => {
    if (!available) return;
    const n = await store.indexObservation(
      5,
      "Title",
      "content",
      ["tag"],
      "/p/a",
      NOW,
    );
    expect(n).toBe(1);
    expect(v2Rows(5).length).toBe(1);
  });

  it("KNN ranks by meaning, max-pools chunks, scores 1 − cosine distance", async () => {
    if (!available) return;
    await store.indexObservation(obs(1, "Ledger sync", "cursor walk batches"));
    await store.indexObservation(obs(2, "Thumbnail sizes", "upload renders"));
    const r = await store.search("ledger cursor", { limit: 5 });
    expect(r[0]!.observationId).toBe(1);
    expect(r[0]!.score).toBeGreaterThan(0);
    expect(r[0]!.score).toBeLessThanOrEqual(1);
    expect(r[0]!.score).toBeCloseTo(1 - r[0]!.distance, 6);
    expect(new Set(r.map((x) => x.observationId)).size).toBe(r.length);
  });

  it("filters by project inside the KNN — another project's rows never return", async () => {
    if (!available) return;
    await store.indexObservation(obs(1, "Ledger sync", "cursor", "/p/a"));
    for (let i = 2; i < 30; i++) {
      await store.indexObservation(obs(i, "Ledger sync", "cursor", "/p/b"));
    }
    const r = await store.search("ledger sync cursor", {
      limit: 3,
      project: "/p/a",
    });
    expect(r.map((x) => x.observationId)).toEqual([1]);
    const all = await store.search("ledger sync cursor", { limit: 50 });
    expect(all.length).toBe(29);
  });

  it("filters by model — rows of another model are ignored", async () => {
    if (!available) return;
    await store.indexObservation(obs(1, "Ledger sync", "cursor"));
    db.run(
      "UPDATE observation_vectors_v2 SET model_id = 'other|q8|384' WHERE rowid = 4",
    );
    expect(await store.search("ledger sync", { limit: 5 })).toEqual([]);
  });

  it("removeObservation / deleteVectorRowsForObservation clear v2 rows and meta", async () => {
    if (!available) return;
    await store.indexObservation(obs(4, "A", "b"));
    await store.indexObservation(obs(6, "C", "d"));
    store.removeObservation(4);
    expect(v2Rows(4)).toEqual([]);
    expect(meta(4)).toEqual([]);
    expect(deleteVectorRowsForObservation(db, 6)).toBe(true);
    expect(v2Rows(6)).toEqual([]);
    expect(meta(6)).toEqual([]);
  });

  it("coverage counts observations embedded with the current model", async () => {
    if (!available) return;
    db.run("CREATE TABLE observations (id INTEGER PRIMARY KEY)");
    db.run("INSERT INTO observations (id) VALUES (1), (2), (3)");
    await store.indexObservation(obs(1, "A", "b"));
    await store.indexObservation(obs(2, "C", "d"));
    db.run(
      "INSERT INTO observation_vector_meta VALUES (3, 'other|q8|384', 1, 1)",
    );
    expect(store.coverage()).toEqual({ covered: 2, total: 3 });
    expect(store.getVectorCount()).toBe(2);
  });

  it("is inert when unavailable", async () => {
    const s = new VectorStore(new Database(":memory:"), embeddings);
    expect(await s.indexObservation(obs(1, "a", "b"))).toBe(0);
    expect(await s.search("a")).toEqual([]);
    s.removeObservation(1);
    expect(s.getVectorCount()).toBe(0);
  });
});
