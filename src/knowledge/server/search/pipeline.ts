/**
 * The server's hybrid search pipeline — the eval's `hybrid-gte` reference
 * (vector top-50 ⊕ identifier-split FTS top-50, shared `rrf`), plus the
 * entity boost for the caller's files and `applyFreshness`.
 *
 * Storage returns both candidate lists from ONE statement
 * (`searchCandidates`); this module only ranks. Without an embedder (not
 * ready, or a query embedding failed) the search is FTS-only and the
 * response says so with `degraded: "fts-only"`.
 */
import {
  applyFreshness,
  entityKey,
  extractEntities,
  identifierTokens,
  queryTerms,
  rrf,
  type Embedder,
} from "../../../retrieval/index.js";
import type {
  ObservationIndex,
  SearchRequest,
  SearchResponse,
} from "../../protocol/index.js";
import type {
  Candidate,
  CandidateLists,
  KnowledgeStorage,
  ProjectScope,
} from "../storage/types.js";

/** Candidates per list (the eval's CANDIDATES). */
export const CANDIDATES = 50;
export const ENTITY_BOOST = 1.25;

export type ScoredIndex = ObservationIndex & { score: number };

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

function trim(c: Candidate, score: number): ScoredIndex {
  return {
    id: c.id,
    uid: c.uid,
    type: c.type,
    title: c.title,
    author: c.author,
    visibility: c.visibility,
    timestamp: c.timestamp,
    filePaths: c.filePaths,
    score,
  };
}

export function rankCandidates(
  lists: CandidateLists,
  opts: {
    now: number;
    limit: number;
    /** false = plain RRF (+ entity boost): the eval's hybrid-gte parity. */
    freshness?: boolean;
  },
): ScoredIndex[] {
  const byId = new Map<number, Candidate>();
  for (const c of [...lists.vector, ...lists.fts]) {
    const seen = byId.get(c.id);
    if (!seen) byId.set(c.id, c);
    else if (c.entityMatch && !seen.entityMatch) {
      byId.set(c.id, { ...seen, entityMatch: true });
    }
  }
  const fused = rrf([
    lists.vector.map((c) => c.id),
    lists.fts.map((c) => c.id),
  ]);
  return fused
    .map(({ id, score }) => {
      const c = byId.get(id)!;
      const boosted = c.entityMatch ? score * ENTITY_BOOST : score;
      return trim(
        c,
        opts.freshness === false
          ? boosted
          : applyFreshness(boosted, c, opts.now),
      );
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit);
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
  /** Default true; false only for the parity eval. */
  freshness?: boolean;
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
  const queryVector =
    a.queryVector !== undefined
      ? a.queryVector
      : await embedQuery(a.embedder, a.req.query);
  const lists = await a.storage.searchCandidates(a.ps, {
    queryVector,
    terms: searchTerms(a.req.query),
    modelId: a.embedder?.modelKey ?? "",
    limit: CANDIDATES,
    types: a.req.types,
    author: a.req.author,
    includeInvalid: a.req.includeInvalid,
    boostKeys: boostKeysFor(a.req.files),
  });
  const results = rankCandidates(lists, {
    now: a.now ?? Date.now(),
    limit: a.req.limit,
    freshness: a.freshness,
  });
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
