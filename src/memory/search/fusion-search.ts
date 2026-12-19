/**
 * Fusion search — the local hybrid path (Phase 10), matching the retrieval
 * core pipeline and the `hybrid-gte` eval adapter:
 *
 * 1. Three candidate lists (50 each, or the page size if larger):
 *    - vector: the store's KNN over the current model's composed vectors,
 *      project-filtered inside the KNN;
 *    - keyword: `observations_fts_v2` with the OR query (`ftsMatchQuery`),
 *      bm25 with title × 2, filters in SQL;
 *    - entity: observations whose entities match `filters.files` or the
 *      query's path-like tokens (empty when there are none).
 * 2. `rrf([vector, keyword, entity], {k: 60, weights: fusionWeights(query)})`
 *    — identifier/error-line queries are keyword-led.
 * 3. The core's multiplicative freshness, then sort and page.
 *
 * Every list is hydrated and filtered alike (type/tags/dates/validity), so a
 * vector or entity hit never bypasses a filter.
 */

import { fusionWeights } from "../../retrieval/fusion.js";
import { rrf } from "../../retrieval/rrf.js";
import { ftsMatchQuery } from "../observation-search.js";
import type { MemoryStore } from "../store.js";
import type { Observation, SearchFilters } from "../types.js";
import type { VectorStore } from "../vector-store.js";
import { applyFreshness, RRF_K } from "./freshness.js";
import type { ScoredObservation } from "./strategies/types.js";

/** Candidates per list (the spike's top-50). */
export const CANDIDATES = 50;
/** Upper bound per list (vec0 KNN `k` is limited; deep pages are rare). */
export const MAX_CANDIDATES = 1000;

export interface FusionDeps {
  store: MemoryStore;
  vectorStore: VectorStore | null;
}

export interface FusionLists {
  vector: number[];
  keyword: number[];
  entity: number[];
}

/** A path-like query token: has a `/` or ends in a file extension. */
const PATH_TOKEN_RE =
  /^(?:[\w.@-]+\/)+[\w.@-]+$|^[\w@-][\w.@-]*\.[A-Za-z0-9]{1,8}$/;

/** Entity values for the entity list: `files` first, then path-like tokens. */
export function queryEntities(
  query: string,
  files: readonly string[] | undefined,
): string[] {
  const out = new Set<string>(files ?? []);
  for (const raw of query.split(/\s+/)) {
    const t = raw.replace(/^[`'"(]+|[`'",;:)]+$/g, "");
    if (t && PATH_TOKEN_RE.test(t) && !/^\d+(\.\d+)*$/.test(t)) out.add(t);
  }
  return [...out];
}

/** True when `obs` passes the filters SQL cannot apply to vector/entity hits. */
export function passesFilters(
  obs: Observation,
  filters: SearchFilters,
  now: number,
): boolean {
  if (filters.project && obs.projectPath !== filters.project) return false;
  if (filters.type && obs.type !== filters.type) return false;
  if (filters.types?.length && !filters.types.includes(obs.type)) return false;
  if (filters.dateStart && obs.timestamp < filters.dateStart) return false;
  if (filters.dateEnd && obs.timestamp > filters.dateEnd) return false;
  for (const tag of filters.tags ?? []) {
    if (!obs.tags.includes(tag)) return false;
  }
  if (!filters.includeInvalid) {
    if (obs.supersededBy != null) return false;
    if (obs.invalidatedAt != null && obs.invalidatedAt <= now) return false;
  }
  return true;
}

/** The three ranked id lists (unfiltered for vector/entity hits). */
export async function fusionCandidates(
  deps: FusionDeps,
  query: string,
  filters: SearchFilters,
): Promise<FusionLists> {
  // deep pages still get candidates, but never an unbounded KNN `k`
  const n = Math.min(
    MAX_CANDIDATES,
    Math.max(CANDIDATES, filters.offset + filters.limit),
  );
  const vectorP = deps.vectorStore?.isAvailable()
    ? deps.vectorStore
        .search(query, { limit: n, project: filters.project })
        .catch(() => [])
    : Promise.resolve([]);
  let keyword: number[] = [];
  const match = ftsMatchQuery(query);
  if (match !== "") {
    try {
      keyword = deps.store
        .searchFTS(match, {
          ...filters,
          orderBy: "relevance",
          limit: n,
          offset: 0,
        })
        .map((o) => o.id);
    } catch {
      keyword = [];
    }
  }
  const entity = deps.store.entityMatches(queryEntities(query, filters.files), {
    project: filters.project,
    limit: n,
  });
  const vector = (await vectorP).map((r) => r.observationId);
  return { vector, keyword, entity };
}

export async function fusionSearch(
  deps: FusionDeps,
  query: string,
  filters: SearchFilters,
  now: number = Date.now(),
): Promise<ScoredObservation[]> {
  const lists = await fusionCandidates(deps, query, filters);
  const fused = rrf([lists.vector, lists.keyword, lists.entity], {
    k: RRF_K,
    weights: fusionWeights(query),
  });
  const byId = new Map(
    deps.store.getObservations(fused.map((f) => f.id)).map((o) => [o.id, o]),
  );
  const scored: ScoredObservation[] = [];
  for (const f of fused) {
    const obs = byId.get(f.id);
    if (!obs || !passesFilters(obs, filters, now)) continue;
    scored.push({ observation: obs, score: applyFreshness(f.score, obs, now) });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(filters.offset, filters.offset + filters.limit);
}
