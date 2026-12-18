/**
 * Vector coverage (Phase 10): how many observations have vectors from the
 * CURRENT embedding model, and whether a re-embed is running. Shown by
 * `sentinal memory stats`, the `memory_stats` MCP tool and
 * `sentinal memory reembed --status`, which must state plainly that
 * coverage is partial while rows are missing — search then fuses the
 * partial vectors with keyword search, so semantic recall is reduced for
 * the rows not yet embedded.
 */

import { DEFAULT_MODEL, vectorModelKey } from "../retrieval/models.js";
import { activeLeaseHolder } from "./reembed.js";
import type { MemoryStore } from "./store.js";
import type { VectorCoverage } from "./types.js";

/** `model_id` of the vectors the current EmbeddingService writes. */
export const CURRENT_VECTOR_MODEL = vectorModelKey(
  DEFAULT_MODEL,
  DEFAULT_MODEL.dtype,
);

/** Coverage for `modelKey`; null when the V16 meta table is missing. */
export function vectorCoverage(
  store: MemoryStore,
  modelKey: string = CURRENT_VECTOR_MODEL,
): VectorCoverage | null {
  try {
    const db = store.getRawDb();
    const total = (
      db.prepare("SELECT COUNT(*) AS n FROM observations").get() as {
        n: number;
      }
    ).n;
    const covered = (
      db
        .prepare(
          `SELECT COUNT(*) AS n FROM observations
           WHERE id IN (SELECT observation_id FROM observation_vector_meta WHERE model_id = ?)`,
        )
        .get(modelKey) as { n: number }
    ).n;
    return {
      modelKey,
      total,
      covered,
      missing: total - covered,
      runningPid: activeLeaseHolder(store),
    };
  } catch {
    return null;
  }
}

/** Plain-language coverage lines (no markdown). */
export function formatCoverage(c: VectorCoverage): string[] {
  if (c.missing === 0) {
    return [
      `Vector coverage: complete — ${c.covered} of ${c.total} observations embedded (${c.modelKey}).`,
    ];
  }
  const lines = [
    `Vector coverage: PARTIAL — only ${c.covered} of ${c.total} observations have ${c.modelKey} vectors; ${c.missing} observations are not embedded yet.`,
    "Until the re-embed completes, search fuses the partial vectors with keyword search, so semantic matches on the missing observations are found by keyword only.",
  ];
  lines.push(
    c.runningPid !== null
      ? `Re-embed running (pid ${c.runningPid}).`
      : "No re-embed is running — the sidecar resumes it on start, or run: sentinal memory reembed",
  );
  return lines;
}

/** Rows in the legacy v1 `observation_vectors` (0 if absent; null if unreadable). */
export function legacyVectorCount(store: MemoryStore): number | null {
  const db = store.getRawDb();
  const exists = db
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE name = 'observation_vectors' AND type = 'table'",
    )
    .get();
  if (!exists) return 0;
  try {
    return (
      db.prepare("SELECT COUNT(*) AS n FROM observation_vectors").get() as {
        n: number;
      }
    ).n;
  } catch {
    return null; // vec0 module not loaded in this process
  }
}

/** `sentinal memory reembed --status`. */
export function runReembedStatus(store: MemoryStore): string {
  const c = vectorCoverage(store);
  if (!c) return "Vector coverage unavailable: the memory schema predates V16.";
  const pct = c.total === 0 ? 100 : Math.floor((c.covered / c.total) * 100);
  const legacy = legacyVectorCount(store);
  return [
    "Re-embed Status",
    "===============",
    "",
    `model: ${c.modelKey}`,
    `coverage: ${c.covered}/${c.total} (${pct}%)`,
    `legacy v1 vectors: ${legacy ?? "unknown (sqlite-vec not loaded)"}`,
    "",
    ...formatCoverage(c),
  ].join("\n");
}
