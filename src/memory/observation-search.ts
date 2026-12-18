/**
 * FTS-only search and result shaping for `MemoryService`.
 *
 * Split out of `service.ts` for length. The service's `searchFtsOnly` /
 * `ftsFetch` / `timeline` delegate here with its `MemoryStore`.
 */

import type { MemoryStore } from "./store.js";
import type {
  Observation,
  SearchFilters,
  SearchResult,
  TimelineEntry,
} from "./types.js";
import { SEARCH_CONSTANTS, SearchFiltersSchema } from "./types.js";
import { applyFreshness, keywordBaseScore } from "./search/freshness.js";
import { ftsOrQuery } from "../retrieval/identifiers.js";

/**
 * Simple FTS search: explicit chronological orders pass straight through;
 * relevance over-fetches and re-ranks by shared freshness.
 */
export function searchFtsOnly(
  store: MemoryStore,
  query: string,
  rawFilters?: Partial<SearchFilters>,
): SearchResult[] {
  const filters = SearchFiltersSchema.parse(rawFilters ?? {});

  // Explicit chronological ordering is passed straight through — no
  // freshness re-rank, so `date_asc`/`date_desc` are preserved exactly.
  if (filters.orderBy !== "relevance") {
    return ftsFetch(store, query, filters).map((obs) => toSearchResult(obs));
  }

  // Relevance mode: over-fetch a larger candidate set (bm25 order), then
  // re-rank by shared freshness (recency + quality) so a fresher/higher-
  // quality item ranked just past the caller's limit CAN surface.
  const candidateLimit = Math.max(filters.limit * 5, 50);
  const candidates = ftsFetch(store, query, {
    ...filters,
    limit: candidateLimit,
    offset: 0,
  });

  const now = Date.now();
  const ranked = candidates
    .map((obs, index) => ({
      obs,
      // Positional base score, mirroring FTSStrategy (single-list RRF).
      score: applyFreshness(keywordBaseScore(index), obs, now),
    }))
    .sort((a, b) => b.score - a.score);

  return ranked
    .slice(filters.offset, filters.offset + filters.limit)
    .map((r) => toSearchResult(r.obs));
}

/** Raw FTS/filter fetch (no freshness re-rank), honoring the given filters. */
export function ftsFetch(
  store: MemoryStore,
  query: string,
  filters: SearchFilters,
): Observation[] {
  if (!query || query.trim() === "") {
    return store.searchFilters(filters);
  }
  const match = ftsMatchQuery(query);
  // Only stop words: nothing to match (an empty MATCH is a syntax error).
  if (match === "") return [];
  try {
    return store.searchFTS(match, filters);
  } catch {
    return store.searchFilters(filters);
  }
}

export function toSearchResult(obs: Observation): SearchResult {
  return {
    id: obs.id,
    title: obs.title,
    type: obs.type,
    timestamp: obs.timestamp,
    score: 0,
    estimatedTokens: Math.ceil(
      (obs.title.length + obs.content.length) /
        SEARCH_CONSTANTS.CHARS_PER_TOKEN_ESTIMATE,
    ),
    snippet: obs.content.slice(0, SEARCH_CONSTANTS.SNIPPET_LENGTH),
    tags: obs.tags,
    filePaths: obs.filePaths,
  };
}

export function toTimelineEntry(
  obs: Observation,
  isAnchor: boolean,
): TimelineEntry {
  return {
    id: obs.id,
    type: obs.type,
    title: obs.title,
    timestamp: obs.timestamp,
    isAnchor,
    snippet: obs.content.slice(0, SEARCH_CONSTANTS.SNIPPET_LENGTH),
  };
}

/**
 * The FTS5 MATCH string for a natural-language query: an OR of its
 * stop-worded terms plus the parts of any identifiers in it, each quoted, so
 * results are ranked by bm25 instead of requiring every word (the old
 * AND-of-quoted-terms query returned nothing for 70–74% of real queries).
 * "" when the query has only stop words.
 */
export function ftsMatchQuery(query: string): string {
  return ftsOrQuery(query);
}
