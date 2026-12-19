/**
 * Vector Row Cleanup
 *
 * The single shared primitive for removing an observation's vector rows
 * (M6a of docs/plans/2026-09-02-audit-medium-remediation.md). Every deletion
 * path — `VectorStore.removeObservation` (used by
 * `MemoryService.deleteObservation` and `updateObservation`) AND the batch
 * prune paths in `MemoryStore` — must go through this, otherwise pruned
 * observations leave orphaned vector rows that permanently consume KNN
 * k-slots (hydration drops them, silently shrinking semantic result sets)
 * and bloat the table unboundedly.
 *
 * Three stores are cleared: the legacy per-field `observation_vectors` (v1),
 * the composed/chunked `observation_vectors_v2` (Phase 10) and the plain
 * `observation_vector_meta` table (the re-embed cursor).
 *
 * Kept dependency-free (no embeddings import) so `store.ts` can use it
 * without pulling in the vector/embedding stack.
 */

import type { Database } from "bun:sqlite";

/**
 * Rowid range reserved per observation in `observation_vectors` (v1):
 * vectors for observation N live at rowids [N*1000, (N+1)*1000).
 */
export const VECTORS_PER_OBSERVATION = 1000;

/**
 * Chunks per observation in `observation_vectors_v2`: rowid `N*4 + chunk`.
 * Matches the core embedder's `maxChunks` default.
 */
export const CHUNKS_PER_OBSERVATION = 4;

/** Delete one rowid range; false when the table or its module is missing. */
function deleteRange(
  db: Database,
  table: string,
  from: number,
  to: number,
): boolean {
  try {
    db.prepare(`DELETE FROM ${table} WHERE rowid >= ? AND rowid < ?`).run(
      from,
      to,
    );
    return true;
  } catch {
    return false;
  }
}

/** v2 rows of one observation (all models). */
export function deleteV2VectorRows(
  db: Database,
  observationId: number,
): boolean {
  const base = observationId * CHUNKS_PER_OBSERVATION;
  return deleteRange(
    db,
    "observation_vectors_v2",
    base,
    base + CHUNKS_PER_OBSERVATION,
  );
}

/** Meta rows of one observation (all models); false without the table. */
export function deleteVectorMeta(db: Database, observationId: number): boolean {
  try {
    db.prepare(
      "DELETE FROM observation_vector_meta WHERE observation_id = ?",
    ).run(observationId);
    return true;
  } catch {
    return false;
  }
}

/**
 * Best-effort delete of ALL vector rows (v1, v2) and vector meta for one
 * observation id.
 *
 * Returns false (without throwing) when no vector table could be touched —
 * the tables do not exist (vector stack never initialized on this DB) or the
 * vec0 module is not loaded on this connection (a virtual table cannot be
 * touched without its module). Callers proceed with the observation delete
 * either way — memory deletion must never fail because vector cleanup can't
 * run.
 */
export function deleteVectorRowsForObservation(
  db: Database,
  observationId: number,
): boolean {
  const base = observationId * VECTORS_PER_OBSERVATION;
  const v1 = deleteRange(
    db,
    "observation_vectors",
    base,
    base + VECTORS_PER_OBSERVATION,
  );
  const v2 = deleteV2VectorRows(db, observationId);
  deleteVectorMeta(db, observationId);
  return v1 || v2;
}
