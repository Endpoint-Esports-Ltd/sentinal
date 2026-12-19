/**
 * Server ranking (Phase 4, binding carry-over from Phase 10): the same
 * fusion and freshness profile as the local hybrid
 * (src/memory/search/fusion-search.ts), so a team's server search ranks
 * like their sidecar does.
 *
 * - Per-query `fusionWeights` over `[vector, keyword, entity]` (fixed order):
 *   identifier and error-line queries are keyword-led.
 * - Entities: `list` mode fuses the entity-matched candidates (in the
 *   two-list fused order) as a third RRF list, like the local entity list;
 *   `boost` mode is Phase 2's ×1.25 multiplier. The default is chosen by the
 *   parity eval (recorded in the plan).
 * - Freshness is a tie-breaker (`SERVER_FRESHNESS` = the local profile,
 *   copied — the server must not import src/memory): recency + use stay
 *   below one RRF rank step; quality and the invalid/superseded demotion
 *   apply in full.
 */
import {
  applyFreshness,
  entityKey,
  extractEntities,
  fusionWeights,
  rrf,
  type FreshnessOptions,
} from "../../../retrieval/index.js";
import type { ObservationIndex } from "../../protocol/index.js";
import type { Candidate, CandidateLists } from "../storage/types.js";

export const SERVER_FRESHNESS: Partial<FreshnessOptions> = {
  maxRecencyBoost: 0.005,
  halfLifeMs: Number.POSITIVE_INFINITY,
  useBonusPerDoubling: 0.0025,
  maxUseBonus: 0.01,
};

export const RRF_K = 60;
export const ENTITY_BOOST = 1.25;

export type EntityMode = "list" | "boost";
/** Chosen by the Phase 4 parity eval (see the plan's Task 8 record). */
export const DEFAULT_ENTITY_MODE: EntityMode = "list";

export type ScoredIndex = ObservationIndex & { score: number };

/** Path-like query tokens (the local `queryEntities` rule). */
const PATH_TOKEN_RE =
  /^(?:[\w.@-]+\/)+[\w.@-]+$|^[\w@-][\w.@-]*\.[A-Za-z0-9]{1,8}$/;

/** Entity keys for the caller's files plus path-like tokens of the query. */
export function queryBoostKeys(
  query: string,
  files: readonly string[] | undefined,
): string[] {
  const paths = new Set<string>(files ?? []);
  for (const raw of query.split(/\s+/)) {
    const t = raw.replace(/^[`'"(]+|[`'",;:)?!]+$/g, "");
    if (t && PATH_TOKEN_RE.test(t) && !/^\d+(\.\d+)*$/.test(t)) paths.add(t);
  }
  if (paths.size === 0) return [];
  return extractEntities({
    title: "",
    content: "",
    filePaths: [...paths],
  }).map(entityKey);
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

export interface RankOptions {
  now: number;
  limit: number;
  /** The query (selects the fusion weights); absent = equal weights. */
  query?: string;
  /** false = plain fusion without freshness. */
  freshness?: boolean;
  entityMode?: EntityMode;
}

export function rankCandidates(
  lists: CandidateLists,
  opts: RankOptions,
): ScoredIndex[] {
  const byId = new Map<number, Candidate>();
  for (const c of [...lists.vector, ...lists.fts]) {
    const seen = byId.get(c.id);
    if (!seen) byId.set(c.id, c);
    else if (c.entityMatch && !seen.entityMatch) {
      byId.set(c.id, { ...seen, entityMatch: true });
    }
  }
  const [wv, wk, we] =
    opts.query !== undefined ? fusionWeights(opts.query) : [1, 1, 1];
  const vector = lists.vector.map((c) => c.id);
  const fts = lists.fts.map((c) => c.id);
  const twoList = rrf([vector, fts], { k: RRF_K, weights: [wv, wk] });
  const mode = opts.entityMode ?? DEFAULT_ENTITY_MODE;
  let fused: { id: number; score: number }[];
  if (mode === "list") {
    const entity = twoList
      .filter((f) => byId.get(f.id)!.entityMatch)
      .map((f) => f.id);
    fused =
      entity.length === 0
        ? twoList
        : rrf([vector, fts, entity], { k: RRF_K, weights: [wv, wk, we] });
  } else {
    fused = twoList.map((f) => ({
      id: f.id,
      score: byId.get(f.id)!.entityMatch ? f.score * ENTITY_BOOST : f.score,
    }));
  }
  return fused
    .map(({ id, score }) => {
      const c = byId.get(id)!;
      return trim(
        c,
        opts.freshness === false
          ? score
          : applyFreshness(score, c, opts.now, SERVER_FRESHNESS),
      );
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, opts.limit);
}
