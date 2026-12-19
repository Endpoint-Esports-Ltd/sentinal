/**
 * The server's hybrid search pipeline — the eval's `hybrid-gte` reference
 * (vector top-50 ⊕ identifier-split BM25 FTS top-50); ranking (per-query
 * `fusionWeights`, entity list/boost, tie-breaker freshness) lives in
 * ranking.ts.
 *
 * Storage returns both candidate lists from ONE statement
 * (`searchCandidates`); this module only ranks. Without an embedder (not
 * ready, or a query embedding failed) the search is FTS-only and the
 * response says so with `degraded: "fts-only"`.
 */
import {
  entityKey,
  extractEntities,
  identifierTokens,
  queryTerms,
  type Embedder,
} from "../../../retrieval/index.js";
import type { SearchRequest, SearchResponse } from "../../protocol/index.js";
import type { ServerMetrics } from "../metrics.js";
import type { KnowledgeStorage, ProjectScope } from "../storage/types.js";
import { queryBoostKeys, rankCandidates, type EntityMode } from "./ranking.js";

/** Candidates per list (the eval's CANDIDATES). */
export const CANDIDATES = 50;

export {
  ENTITY_BOOST,
  SERVER_FRESHNESS,
  rankCandidates,
  type EntityMode,
  type ScoredIndex,
} from "./ranking.js";

/** FTS OR-terms: stop-worded query terms ∪ identifier parts, `[a-z0-9]+`. */
export function searchTerms(query: string): string[] {
  const parts = identifierTokens(query).flatMap((t) => queryTerms(t));
  return [...new Set([...queryTerms(query), ...parts])].filter((t) =>
    /^[a-z0-9]+$/.test(t),
  );
}

export function boostKeysFor(files: readonly string[] | undefined): string[] {
  if (!files || files.length === 0) return [];
  return extractEntities({ title: "", content: "", filePaths: files }).map(
    entityKey,
  );
}

export interface SearchProjectArgs {
  storage: KnowledgeStorage;
  /** Null when the embedder is not ready: FTS-only. */
  embedder: Embedder | null;
  ps: ProjectScope;
  req: Pick<SearchRequest, "query" | "limit"> &
    Partial<Omit<SearchRequest, "query" | "limit">>;
  /** A precomputed query vector (batch search embeds all queries at once). */
  queryVector?: Float32Array | null;
  now?: number;
  /** Default true (the tie-breaker profile); false = plain fusion. */
  freshness?: boolean;
  /** Eval knob; production uses `DEFAULT_ENTITY_MODE`. */
  entityMode?: EntityMode;
  /** Per-stage histograms (embed, db, rank), labelled with the vector plan. */
  metrics?: Pick<ServerMetrics, "searchStage"> &
    Partial<Pick<ServerMetrics, "searchPrune">>;
}

export async function embedQuery(
  embedder: Embedder | null,
  query: string,
): Promise<Float32Array | null> {
  if (!embedder) return null;
  try {
    return (await embedder.embedQueries([query]))[0] ?? null;
  } catch {
    return null;
  }
}

export async function searchProject(
  a: SearchProjectArgs,
): Promise<SearchResponse> {
  const t0 = performance.now();
  const embedded = a.queryVector === undefined;
  const queryVector = embedded
    ? await embedQuery(a.embedder, a.req.query)
    : (a.queryVector ?? null);
  const t1 = performance.now();
  const lists = await a.storage.searchCandidates(a.ps, {
    queryVector,
    terms: searchTerms(a.req.query),
    modelId: a.embedder?.modelKey ?? "",
    limit: CANDIDATES,
    types: a.req.types,
    author: a.req.author,
    includeInvalid: a.req.includeInvalid,
    boostKeys: queryBoostKeys(a.req.query, a.req.files),
  });
  const t2 = performance.now();
  const results = rankCandidates(lists, {
    now: a.now ?? Date.now(),
    limit: a.req.limit,
    query: a.req.query,
    freshness: a.freshness,
    entityMode: a.entityMode,
  });
  if (a.metrics) {
    const plan = lists.plan ?? (queryVector ? "exact" : "none");
    const stage = (name: string, ms: number) =>
      a.metrics!.searchStage.observe({ stage: name, plan }, ms / 1000);
    if (embedded && a.embedder) stage("embed", t1 - t0);
    stage("db", t2 - t1);
    stage("rank", performance.now() - t2);
    if (lists.prune) a.metrics.searchPrune?.inc({ result: lists.prune });
  }
  return queryVector ? { results } : { results, degraded: "fts-only" };
}

/** Query vectors for a batch, in one `embedQueries` call (null = FTS-only). */
export async function embedBatch(
  embedder: Embedder | null,
  queries: readonly string[],
): Promise<(Float32Array | null)[]> {
  if (!embedder) return queries.map(() => null);
  try {
    return await embedder.embedQueries(queries);
  } catch {
    return queries.map(() => null);
  }
}
