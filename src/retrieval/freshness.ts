/**
 * Freshness weighting, applied at SEARCH TIME only.
 *
 * Successor of `src/memory/search/freshness.ts` (which Phase 10 switches
 * over). Same ingredients — a linear recency boost over 90 days (max 0.1)
 * and a quality multiplier floored at 0.1 — but applied multiplicatively,
 * because RRF scores (≈0.016–0.033) are not on the 0..1 scale the old
 * additive boost assumed. Decay no longer rewrites stored quality scores: it
 * is computed here from the time since the item was last used (or created),
 * like GitHub Copilot Memory's use-resets-expiry rule. Nothing is deleted.
 *
 *   score × (1 + maxRecencyBoost × recency) × (1 + useBonus)
 *         × max(minMultiplier, quality × decay × validity)
 */

const DAY = 24 * 60 * 60 * 1000;

export interface FreshnessOptions {
  recencyWindowMs: number;
  maxRecencyBoost: number;
  halfLifeMs: number;
  minMultiplier: number;
  /** Multiplier for invalidated or superseded items. */
  invalidMultiplier: number;
  /** Use bonus = min(maxUseBonus, useBonusPerDoubling × log2(1 + useCount)). */
  useBonusPerDoubling: number;
  maxUseBonus: number;
}

export const FRESHNESS_DEFAULTS: Readonly<FreshnessOptions> = {
  recencyWindowMs: 90 * DAY,
  maxRecencyBoost: 0.1,
  halfLifeMs: 180 * DAY,
  minMultiplier: 0.1,
  invalidMultiplier: 0.25,
  useBonusPerDoubling: 0.05,
  maxUseBonus: 0.2,
};

export interface FreshnessInput {
  timestamp: number;
  qualityScore?: number;
  lastUsedAt?: number | null;
  useCount?: number;
  invalidatedAt?: number | null;
  supersededBy?: number | string | null;
}

/** Weight a base relevance score by recency, use, quality and validity. */
export function applyFreshness(
  score: number,
  obs: FreshnessInput,
  now: number,
  options: Partial<FreshnessOptions> = {},
): number {
  const o = { ...FRESHNESS_DEFAULTS, ...options };

  const age = Math.max(0, now - obs.timestamp);
  const recency = Math.max(0, 1 - age / o.recencyWindowMs);

  const uses = Math.max(0, obs.useCount ?? 0);
  const useBonus = Math.min(
    o.maxUseBonus,
    o.useBonusPerDoubling * Math.log2(1 + uses),
  );

  const lastTouch = Math.max(obs.lastUsedAt ?? obs.timestamp, obs.timestamp);
  const idle = Math.max(0, now - lastTouch);
  const decay = 0.5 ** (idle / o.halfLifeMs);

  const invalid =
    (obs.invalidatedAt != null && obs.invalidatedAt <= now) ||
    obs.supersededBy != null;
  const validity = invalid ? o.invalidMultiplier : 1;

  const quality = obs.qualityScore ?? 1;
  const multiplier = Math.max(o.minMultiplier, quality * decay * validity);

  return (
    score * (1 + o.maxRecencyBoost * recency) * (1 + useBonus) * multiplier
  );
}
