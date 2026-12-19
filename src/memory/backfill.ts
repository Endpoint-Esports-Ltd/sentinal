/**
 * Observation Vector Backfill
 *
 * After vector search initializes, the sidecar calls this (fire-and-forget)
 * to embed every observation that has no vectors from the current model —
 * new rows saved while the sidecar was down, and, after Phase 10's model
 * change, the whole store (the re-embed). Delegates to `reembedVectors`
 * (`./reembed.ts`): newest first, one observation per tick with a pacing
 * delay, resumable, single-flight and lease-guarded against a concurrent
 * `sentinal memory reembed`.
 */

import { countMissingVectors, reembedVectors } from "./reembed.js";
import type { MemoryStore } from "./store.js";
import type { VectorStore } from "./vector-store.js";

export interface BackfillResult {
  /** Observations found without vectors */
  scanned: number;
  /** Observations successfully indexed */
  indexed: number;
}

export interface BackfillOptions {
  /** Pause between observations in ms (default 25). Use 0 to disable. */
  delayMs?: number;
}

/** Index all observations that have no vectors for the current model yet. */
export async function backfillVectors(
  store: MemoryStore,
  vectorStore: VectorStore,
  log?: (msg: string) => void,
  opts: BackfillOptions = {},
): Promise<BackfillResult> {
  if (!vectorStore.isAvailable()) {
    return { scanned: 0, indexed: 0 };
  }

  const missing = countMissingVectors(store, vectorStore.modelKey);
  log?.(`sidecar: vector backfill started (${missing} unindexed)`);
  const r = await reembedVectors(store, vectorStore, {
    delayMs: opts.delayMs,
    log: log && ((m) => log(`sidecar: ${m}`)),
  });
  if (r.skipped === "lease") {
    log?.(`sidecar: re-embed already running (pid ${r.holder}) — skipped`);
  } else if (r.skipped === "running") {
    log?.("sidecar: re-embed already running in this process — skipped");
  }
  log?.(
    `sidecar: vector backfill complete (indexed ${r.indexed} of ${r.scanned}` +
      `${r.failed > 0 ? `, ${r.failed} failed` : ""})`,
  );
  return { scanned: r.scanned, indexed: r.indexed };
}
