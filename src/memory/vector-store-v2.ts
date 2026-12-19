/**
 * SQL for the v2 vector store (Phase 10): `observation_vectors_v2` (vec0,
 * cosine; `model_id` and `project` metadata columns usable as KNN filters in
 * sqlite-vec ≥ 0.1.6; `observation_id` / `chunk` auxiliary) and
 * `observation_vector_meta` (plain table, also created by migration V16).
 *
 * The vec0 table needs the sqlite-vec extension, which only
 * `VectorStore.initialize()` loads — so it is created here, not in V16.
 */

import type { Database } from "bun:sqlite";
import { EmbeddingService } from "./embeddings.js";
import {
  CHUNKS_PER_OBSERVATION,
  deleteV2VectorRows,
  deleteVectorMeta,
} from "./vector-cleanup.js";

/** sqlite-vec's largest accepted `k`. */
const MAX_K = 4096;

export function createV2Tables(db: Database, dim: number): void {
  db.run(`
    CREATE VIRTUAL TABLE IF NOT EXISTS observation_vectors_v2 USING vec0(
      embedding float[${dim}] distance_metric=cosine,
      model_id text,
      project text,
      +observation_id integer,
      +chunk integer
    )
  `);
  db.run(`CREATE TABLE IF NOT EXISTS observation_vector_meta (
    observation_id INTEGER NOT NULL,
    model_id TEXT NOT NULL,
    chunks INTEGER NOT NULL,
    embedded_at INTEGER NOT NULL,
    PRIMARY KEY (observation_id, model_id)
  )`);
}

/**
 * Replace an observation's vectors: delete its v2 rows and meta (every
 * model), insert the chunks at rowid `id*4 + chunk`, record the meta row.
 * One transaction.
 */
export function writeObservationVectors(
  db: Database,
  observationId: number,
  chunks: readonly Float32Array[],
  opts: { modelKey: string; project: string; now?: number },
): void {
  if (chunks.length > CHUNKS_PER_OBSERVATION) {
    throw new Error(
      `${chunks.length} chunks exceed the ${CHUNKS_PER_OBSERVATION} reserved per observation`,
    );
  }
  const insert = db.prepare(
    `INSERT INTO observation_vectors_v2(rowid, embedding, model_id, project, observation_id, chunk)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  const meta = db.prepare(
    `INSERT INTO observation_vector_meta (observation_id, model_id, chunks, embedded_at)
     VALUES (?, ?, ?, ?)`,
  );
  db.transaction(() => {
    if (!deleteV2VectorRows(db, observationId)) {
      throw new Error("observation_vectors_v2 is not available");
    }
    deleteVectorMeta(db, observationId);
    chunks.forEach((v, chunk) => {
      insert.run(
        observationId * CHUNKS_PER_OBSERVATION + chunk,
        EmbeddingService.toBlob(v),
        opts.modelKey,
        opts.project,
        observationId,
        chunk,
      );
    });
    meta.run(
      observationId,
      opts.modelKey,
      chunks.length,
      opts.now ?? Date.now(),
    );
  })();
}

export interface KnnRow {
  observationId: number;
  distance: number;
}

/** KNN over one model's vectors, optionally one project's, nearest first. */
export function knnV2(
  db: Database,
  queryBlob: Uint8Array,
  opts: { k: number; modelKey: string; project?: string },
): KnnRow[] {
  const params: (Uint8Array | number | string)[] = [
    queryBlob,
    Math.min(Math.max(1, opts.k), MAX_K),
    opts.modelKey,
  ];
  let sql = `SELECT observation_id, distance FROM observation_vectors_v2
    WHERE embedding MATCH ? AND k = ? AND model_id = ?`;
  if (opts.project) {
    sql += " AND project = ?";
    params.push(opts.project);
  }
  sql += " ORDER BY distance";
  return (
    db.prepare(sql).all(...params) as {
      observation_id: number;
      distance: number;
    }[]
  ).map((r) => ({ observationId: r.observation_id, distance: r.distance }));
}

/** `{covered, total}`: observations with a meta row for `modelKey`. */
export function coverageOf(
  db: Database,
  modelKey: string,
): { covered: number; total: number } {
  const count = (sql: string, ...p: string[]): number => {
    try {
      return (db.prepare(sql).get(...p) as { n: number }).n;
    } catch {
      return 0;
    }
  };
  return {
    covered: count(
      `SELECT COUNT(*) AS n FROM observation_vector_meta m
        WHERE m.model_id = ?
          AND EXISTS (SELECT 1 FROM observations o WHERE o.id = m.observation_id)`,
      modelKey,
    ),
    total: count("SELECT COUNT(*) AS n FROM observations"),
  };
}

/** v2 vector rows (chunks) of one model. */
export function countV2Vectors(db: Database, modelKey: string): number {
  try {
    return (
      db
        .prepare(
          "SELECT COALESCE(SUM(chunks), 0) AS n FROM observation_vector_meta WHERE model_id = ?",
        )
        .get(modelKey) as { n: number }
    ).n;
  } catch {
    return 0;
  }
}
