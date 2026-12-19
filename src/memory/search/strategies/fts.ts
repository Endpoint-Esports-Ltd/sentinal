/**
 * FTS Strategy
 *
 * SQLite FTS5 keyword search. Used as the fallback when vector search
 * is unavailable, or when the user requests exact keyword matching.
 */

import type { MemoryStore } from "../../store.js";
import type { SearchFilters } from "../../types.js";
import type { SearchStrategy, ScoredObservation } from "./types.js";
import { ftsMatchQuery } from "../../observation-search.js";
import { applyFreshness, keywordBaseScore } from "../freshness.js";

export class FTSStrategy implements SearchStrategy {
  readonly name = "fts";
  private store: MemoryStore;

  constructor(store: MemoryStore) {
    this.store = store;
  }

  async search(
    query: string,
    filters: SearchFilters,
  ): Promise<ScoredObservation[]> {
    const ftsQuery = ftsMatchQuery(query);
    if (ftsQuery === "") return [];

    try {
      const observations = this.store.searchFTS(ftsQuery, filters);
      // Base score = RRF of the single keyword list; relevance order is
      // re-ranked by the shared freshness, explicit date orders are kept.
      const now = Date.now();
      const scored = observations.map((obs, index) => ({
        observation: obs,
        score: applyFreshness(keywordBaseScore(index), obs, now),
      }));
      if (filters.orderBy === "relevance") {
        scored.sort((a, b) => b.score - a.score);
      }
      return scored;
    } catch {
      // FTS query syntax error — fall back to filter search
      const observations = this.store.searchFilters(filters);
      return observations.map((obs, index) => ({
        observation: obs,
        score: 1.0 - index * 0.01,
      }));
    }
  }
}
