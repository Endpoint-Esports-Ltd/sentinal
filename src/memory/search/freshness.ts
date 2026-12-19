/**
 * Freshness weighting — the single shared formula for every local search
 * path (hybrid fusion, FTS-only strategy, the service's FTS fallback).
 *
 * Phase 10: a thin adapter over the retrieval core's MULTIPLICATIVE
 * freshness (`src/retrieval/freshness.ts`) — recency boost, use bonus,
 * quality, decay since last use, and a demotion for invalidated /
 * superseded rows — with the local profile below. The old additive `(base + 0.1·recency) ×
 * quality` assumed 0..1 base scores; RRF scores are ≈ 0.016–0.05, which the
 * additive boost swamped.
 */

import {
  applyFreshness as coreFreshness,
  type FreshnessInput,
  type FreshnessOptions,
} from "../../retrieval/freshness.js";

/**
 * The local search profile: freshness is a TIE-BREAKER. Adjacent RRF ranks
 * differ by only ~1.6 % (1/61 vs 1/62, also in a keyword-led fusion), so the
 * core defaults (+10 % recency, a 180-day half-life decay at search time,
 * +20 % use bonus) reorder relevant hits by age: measured on both eval
 * corpora they cut nDCG@10 from .812 to .533 (synthetic) and .889 to .528
 * (private), losing B and C to keyword-only search. With this profile the
 * combined age + use effect stays below one rank step (≤ 1.5 %), quality
 * (incl. the maintenance decay of stored quality scores) and the
 * invalid/superseded demotion still apply in full.
 */
export const LOCAL_FRESHNESS: Partial<FreshnessOptions> = {
  maxRecencyBoost: 0.005,
  halfLifeMs: Number.POSITIVE_INFINITY,
  useBonusPerDoubling: 0.0025,
  maxUseBonus: 0.01,
};

/** RRF rank offset (the core's default `k`). */
export const RRF_K = 60;

/** Weight a base relevance score by recency, use, quality and validity. */
export function applyFreshness(
  baseScore: number,
  obs: FreshnessInput,
  now: number,
): number {
  return coreFreshness(baseScore, obs, now, LOCAL_FRESHNESS);
}

/**
 * Base score of the `index`-th (0-based) row of a keyword-only ranking: the
 * RRF score of that single list, so the FTS-only paths and the hybrid fusion
 * are on the same scale.
 */
export function keywordBaseScore(index: number): number {
  return 1 / (RRF_K + index + 1);
}
