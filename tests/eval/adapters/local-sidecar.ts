/**
 * The REAL local pipeline: `MemoryStore` + `VectorStore` + `EmbeddingService`
 * + `SearchOrchestrator` + `MemoryService` from `src/memory`, over a
 * temporary database — what the sidecar answers `memory_search` with. This is
 * the adapter that gates changes to the local search path.
 *
 * Observations are inserted through the store (as the sidecar does), then
 * vectors are filled by the sidecar's own backfill/re-embed. Timestamps are
 * shifted so the newest observation is one day old (relative ages kept), so
 * freshness sees the corpus as current work. Search is global (no project
 * filter), like the reference adapters.
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { backfillVectors } from "../../../src/memory/backfill.js";
import { missingVectorIds } from "../../../src/memory/reembed.js";
import { EmbeddingService } from "../../../src/memory/embeddings.js";
import { SearchOrchestrator } from "../../../src/memory/search/orchestrator.js";
import { MemoryService } from "../../../src/memory/service.js";
import { MemoryStore } from "../../../src/memory/store.js";
import type {
  Observation,
  ObservationType,
} from "../../../src/memory/types.js";
import {
  VectorStore,
  loadCustomSqlite,
} from "../../../src/memory/vector-store.js";
import type {
  EvalObservation,
  ObservationId,
  RetrievalAdapter,
} from "../types.js";
import { contextQuery } from "./session.js";
import { buildRestoreLists } from "../../../src/memory/restore.js";
import {
  buildSessionContext,
  type ContextItem,
} from "../../../src/retrieval/session-context.js";

const DAY = 86_400_000;
export const EVAL_PROJECT = "/eval/project";

export interface LocalSidecarOptions {
  /** `false` = no vector stack (FTS-only degradation path). */
  vectors?: boolean;
  /** Injected embedding service (tests). */
  createEmbeddings?: () => EmbeddingService;
  /**
   * Fraction (0..1) of observations to embed, newest first — the state
   * while the re-embed is running. Default: `SENTINAL_EVAL_COVERAGE`, else 1.
   */
  coverage?: number;
}

/** `SENTINAL_EVAL_COVERAGE` → 0..1 (absent or invalid → 1, full coverage). */
export function coverageFromEnv(raw: string | undefined): number {
  const n = raw === undefined || raw.trim() === "" ? NaN : Number(raw);
  return Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : 1;
}

/** Shift timestamps so the newest is `now − 1 day`; relative ages kept. */
export function shiftToNow(
  observations: readonly EvalObservation[],
  now = Date.now(),
): EvalObservation[] {
  const newest = Math.max(...observations.map((o) => o.timestamp));
  const delta = now - DAY - newest;
  return observations.map((o) => ({ ...o, timestamp: o.timestamp + delta }));
}

export interface LocalSidecarAdapter extends RetrievalAdapter {
  tempDir(): string;
  /** Corpus ids that have current-model vectors. */
  embedded(): ObservationId[];
}

export function createLocalSidecarAdapter(
  opts: LocalSidecarOptions = {},
): LocalSidecarAdapter {
  const useVectors = opts.vectors ?? true;
  let dir = "";
  let store: MemoryStore | null = null;
  let service: MemoryService | null = null;
  const toCorpus = new Map<number, ObservationId>();
  let shift = 0;

  async function search(query: string, k: number): Promise<ObservationId[]> {
    const results = await service!.search(query, { limit: k });
    return results
      .map((r) => toCorpus.get(r.id))
      .filter((id): id is ObservationId => id !== undefined);
  }

  return {
    name: useVectors ? "local-sidecar" : "local-sidecar-fts",
    tempDir: () => dir,
    embedded() {
      if (!store) return [];
      const rows = store
        .getRawDb()
        .prepare("SELECT observation_id AS id FROM observation_vector_meta")
        .all() as { id: number }[];
      return rows
        .map((r) => toCorpus.get(r.id))
        .filter((id): id is ObservationId => id !== undefined);
    },
    async index(obs) {
      // Homebrew SQLite (macOS) must be set before the first Database.
      loadCustomSqlite();
      dir = mkdtempSync(join(tmpdir(), "sentinal-eval-"));
      store = new MemoryStore(join(dir, "memory.db"));
      const shifted = shiftToNow(obs);
      shift = obs.length ? shifted[0]!.timestamp - obs[0]!.timestamp : 0;
      for (const o of shifted) {
        const row = store.insertObservation({
          sessionId: "eval",
          projectPath: EVAL_PROJECT,
          timestamp: o.timestamp,
          type: o.type as ObservationType,
          title: o.title,
          content: o.content,
          filePaths: o.filePaths,
          tags: o.tags,
          metadata: o.shared ? { shared: true } : {},
        });
        toCorpus.set(row.id, o.id);
      }
      if (!useVectors) {
        service = new MemoryService({
          store,
          orchestrator: new SearchOrchestrator(store, null),
        });
        return;
      }
      const embeddings =
        opts.createEmbeddings?.() ??
        new EmbeddingService({
          cacheDir: process.env.SENTINAL_EVAL_MODEL_CACHE,
        });
      const vectorStore = new VectorStore(store.getRawDb(), embeddings);
      await vectorStore.initialize();
      if (!vectorStore.isAvailable()) {
        throw new Error(`vector store: ${vectorStore.getInitError()}`);
      }
      await embeddings.initialize();
      if (!embeddings.isAvailable()) {
        throw new Error(`embeddings: ${embeddings.getInitError()}`);
      }
      const orchestrator = new SearchOrchestrator(store, vectorStore);
      service = new MemoryService({ store, vectorStore, orchestrator });
      const coverage =
        opts.coverage ?? coverageFromEnv(process.env.SENTINAL_EVAL_COVERAGE);
      if (coverage >= 1) {
        await backfillVectors(store, vectorStore, undefined, { delayMs: 0 });
      } else {
        // what the re-embed has done after `coverage` of its run: the
        // newest rows first (`missingVectorIds` is its own work order)
        const n = Math.round(coverage * obs.length);
        for (const id of missingVectorIds(store, vectorStore.modelKey, n)) {
          await vectorStore.indexObservation(store.getObservation(id)!);
        }
      }
    },
    search,
    // The sidecar's own restore lists (`buildRestoreLists`), time-shifted
    // like the index: only observations before the session's `now`.
    async sessionContext(c, budget, { diversify }) {
      const now = c.now + shift;
      const lists = await buildRestoreLists(service!, {
        projectPath: EVAL_PROJECT,
        query: contextQuery(c.context),
        changedFiles: c.context.changedFiles,
        before: now,
        now,
      });
      const item = (o: Observation): ContextItem | null => {
        const id = toCorpus.get(o.id);
        return id === undefined
          ? null
          : { id, type: o.type, title: o.title, timestamp: o.timestamp };
      };
      const map = (l: readonly Observation[]) =>
        l.map(item).filter((i): i is ContextItem => i !== null);
      const ctx = buildSessionContext(
        {
          core: map(lists.core),
          recent: map(lists.recent),
          hybrid: map(lists.hybrid),
          entityHits: map(lists.entityHits),
        },
        { budgetTokens: budget, diversify, now },
      );
      return { ids: ctx.items.map((i) => i.id), tokens: ctx.usedTokens };
    },
    async close() {
      service?.close();
      service = null;
      store = null;
      if (dir) rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const createAdapter = (): RetrievalAdapter =>
  createLocalSidecarAdapter();
