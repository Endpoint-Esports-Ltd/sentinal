/**
 * Hybrid reference adapter — the pipeline Phase 10 and the server adopt:
 * composed-text vectors from the shared embedder (gte-small q8, chunk
 * max-pool, exact cosine top-50) fused by RRF with the fts-identsplit
 * top-50, weighted per query by `fusionWeights` (identifier and error-line
 * queries are keyword-led; Phase 10 Task 3). Session context goes through `buildSessionContext`, with MMR
 * vectors when `diversify` is on.
 *
 * The real model loads through `resolveTransformersV3` (run
 * `sentinal memory setup`, or `bun install` in a checkout) and downloads
 * into SENTINAL_EVAL_MODEL_CACHE (default $SENTINAL_HOME/models).
 */

import { homedir } from "node:os";
import { join } from "node:path";
import { resolveTransformersV3 } from "../../../src/memory/native-deps.js";
import { composeEmbeddingText } from "../../../src/retrieval/compose.js";
import { createEmbedder } from "../../../src/retrieval/embedder.js";
import type { Embedder } from "../../../src/retrieval/embedder.js";
import { fusionWeights } from "../../../src/retrieval/fusion.js";
import { rrf } from "../../../src/retrieval/rrf.js";
import type { TransformersLoader } from "../../../src/retrieval/types.js";
import type {
  EvalObservation,
  ObservationId,
  RetrievalAdapter,
} from "../types.js";
import { createFtsIndex } from "./fts-identsplit.js";
import { evalSessionContext } from "./session.js";

export const CANDIDATES = 50;

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  for (let i = 0; i < a.length; i++) s += a[i]! * b[i]!;
  return s;
}

export function createHybridAdapter(
  opts: { loader?: TransformersLoader; embedder?: Embedder } = {},
): RetrievalAdapter {
  const embedder =
    opts.embedder ??
    createEmbedder({
      loader: opts.loader ?? (() => resolveTransformersV3()),
      cacheDir:
        process.env.SENTINAL_EVAL_MODEL_CACHE ??
        join(
          process.env.SENTINAL_HOME ?? join(homedir(), ".sentinal"),
          "models",
        ),
    });
  const fts = createFtsIndex();
  let observations: readonly EvalObservation[] = [];
  let chunks: Float32Array[][] = [];
  const firstVector = new Map<ObservationId, Float32Array>();

  async function vectorTop(query: string, k: number): Promise<ObservationId[]> {
    const [q] = await embedder.embedQueries([query]);
    return observations
      .map((o, i) => ({
        id: o.id,
        score: Math.max(...chunks[i]!.map((v) => dot(q!, v))),
      }))
      .sort((a, b) => b.score - a.score)
      .slice(0, k)
      .map((s) => s.id);
  }

  async function search(query: string, k: number): Promise<ObservationId[]> {
    // [vector, keyword, entity] — the eval has no session files, so no entities
    const lists = [
      await vectorTop(query, CANDIDATES),
      fts.search(query, CANDIDATES),
      [],
    ];
    return rrf(lists, { weights: fusionWeights(query) })
      .slice(0, k)
      .map((f) => f.id);
  }

  return {
    name: "hybrid-gte",
    async index(obs) {
      observations = obs;
      fts.index(obs);
      chunks = await embedder.embedDocuments(obs.map(composeEmbeddingText));
      firstVector.clear();
      obs.forEach((o, i) => firstVector.set(o.id, chunks[i]![0]!));
    },
    search,
    sessionContext(c, budget, { diversify }) {
      return evalSessionContext({
        observations,
        case: c,
        budget,
        diversify,
        search,
        vectors: firstVector,
      });
    },
    async close() {
      fts.close();
      await embedder.close();
    },
  };
}

export const createAdapter = (): RetrievalAdapter => createHybridAdapter();
