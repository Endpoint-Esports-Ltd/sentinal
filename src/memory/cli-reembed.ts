/**
 * `sentinal memory reembed [--status]` (Phase 10).
 *
 * - `--status`: current-model vector coverage, stated plainly as PARTIAL
 *   while rows are missing, and whether a re-embed is running.
 * - no flag: run the re-embed in the foreground (resumable; Ctrl-C stops
 *   after the current observation). It shares the cross-process lease with
 *   the sidecar's background run, so only one embeds at a time — when the
 *   sidecar holds it, this reports that and exits.
 */

import { EmbeddingService } from "./embeddings.js";
import type { ParsedArgs } from "./cli-commands.js";
import {
  formatCoverage,
  runReembedStatus,
  vectorCoverage,
} from "./reembed-status.js";
import { reembedVectors } from "./reembed.js";
import { MemoryStore } from "./store.js";
import { VectorStore } from "./vector-store.js";

export interface ReembedCommandDeps {
  store?: MemoryStore;
  createVectorStore?: (store: MemoryStore) => VectorStore;
  log?: (msg: string) => void;
  delayMs?: number;
}

function coverageText(store: MemoryStore): string[] {
  const c = vectorCoverage(store);
  return c ? ["", ...formatCoverage(c)] : [];
}

export async function runReembedCommand(
  args: ParsedArgs,
  deps: ReembedCommandDeps = {},
): Promise<string> {
  const store = deps.store ?? new MemoryStore();
  try {
    if (args.flags.status === "true") return runReembedStatus(store);
    if (process.env.SENTINAL_DISABLE_VECTOR_SEARCH === "1") {
      process.exitCode = 1;
      return [
        "Re-embed refused: vector search is disabled (SENTINAL_DISABLE_VECTOR_SEARCH=1).",
        ...coverageText(store),
      ].join("\n");
    }

    const vectorStore =
      deps.createVectorStore?.(store) ??
      new VectorStore(store.getRawDb(), new EmbeddingService());
    await vectorStore.initialize();
    if (!vectorStore.isAvailable()) {
      process.exitCode = 1;
      return [
        "Vector search is not available. Run: sentinal memory setup",
        ...coverageText(store),
      ].join("\n");
    }

    const ac = new AbortController();
    const onSigint = () => ac.abort();
    process.once("SIGINT", onSigint);
    try {
      const r = await reembedVectors(store, vectorStore, {
        delayMs: deps.delayMs ?? 0,
        log: deps.log ?? ((m) => console.error(m)),
        signal: ac.signal,
      });
      const head =
        r.skipped === "lease"
          ? `Re-embed already running in another process (pid ${r.holder}).`
          : r.skipped === "running"
            ? "Re-embed already running in this process."
            : `Re-embed ${r.aborted ? "interrupted" : "finished"}: indexed ${r.indexed} of ${r.scanned}` +
              (r.failed > 0 ? `, ${r.failed} failed` : "") +
              ".";
      return [head, ...coverageText(store)].join("\n");
    } finally {
      process.off("SIGINT", onSigint);
    }
  } finally {
    if (!deps.store) store.close();
  }
}
