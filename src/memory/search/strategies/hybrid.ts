/**
 * Hybrid Strategy
 *
 * The default when vector search is available: the Phase 10 fusion search
 * (`../fusion-search.ts`) — vector + keyword + entity lists fused by
 * weighted RRF (`fusionWeights`), then the core's multiplicative freshness.
 * Replaces the pre-Phase-10 `0.7·vector + 0.3·positional FTS` merge.
 */

import type { MemoryStore } from "../../store.js";
import type { SearchFilters } from "../../types.js";
import type { VectorStore } from "../../vector-store.js";
import { fusionSearch } from "../fusion-search.js";
import type { SearchStrategy, ScoredObservation } from "./types.js";

export class HybridStrategy implements SearchStrategy {
  readonly name = "hybrid";
  private store: MemoryStore;
  private vectorStore: VectorStore;

  constructor(store: MemoryStore, vectorStore: VectorStore) {
    this.store = store;
    this.vectorStore = vectorStore;
  }

  search(query: string, filters: SearchFilters): Promise<ScoredObservation[]> {
    return fusionSearch(
      { store: this.store, vectorStore: this.vectorStore },
      query,
      filters,
    );
  }
}
