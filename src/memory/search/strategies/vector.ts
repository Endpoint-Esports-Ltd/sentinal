/**
 * Vector Strategy
 *
 * Pure semantic search via sqlite-vec. Finds observations by meaning
 * rather than keyword matching: the store's KNN over the current model's
 * composed vectors, filtered by project inside the KNN and max-pooled per
 * observation. No recency window — freshness handles age.
 */

import type { MemoryStore } from "../../store.js";
import type { VectorStore } from "../../vector-store.js";
import type { SearchFilters } from "../../types.js";
import { passesFilters } from "../fusion-search.js";
import type { SearchStrategy, ScoredObservation } from "./types.js";

export class VectorStrategy implements SearchStrategy {
  readonly name = "vector";
  private store: MemoryStore;
  private vectorStore: VectorStore;

  constructor(store: MemoryStore, vectorStore: VectorStore) {
    this.store = store;
    this.vectorStore = vectorStore;
  }

  async search(
    query: string,
    filters: SearchFilters,
  ): Promise<ScoredObservation[]> {
    const scored = await this.vectorStore.search(query, {
      limit: filters.limit * 2, // over-fetch for the type/tag/date filters
      project: filters.project,
    });
    if (scored.length === 0) return [];

    const topIds = scored.map((s) => s.observationId);
    const now = Date.now();

    // Fetch full observations
    const observations = this.store.getObservations(topIds);
    const obsMap = new Map(observations.map((o) => [o.id, o]));

    // Apply additional filters (type, tags, date range)
    const results: ScoredObservation[] = [];
    for (const s of scored) {
      const obs = obsMap.get(s.observationId);
      if (!obs) continue;
      if (!passesFilters(obs, filters, now)) continue;
      results.push({ observation: obs, score: s.score });
      if (results.length >= filters.limit) break;
    }

    return results;
  }
}
