import { describe, expect, it } from "bun:test";
import { applyFreshness, FRESHNESS_DEFAULTS } from "./freshness.js";

const DAY = 24 * 60 * 60 * 1000;
const now = 1_000 * DAY;
const obs = (o: Partial<Parameters<typeof applyFreshness>[1]> = {}) => ({
  timestamp: now,
  ...o,
});

describe("applyFreshness", () => {
  it("boosts a brand-new item by the max recency boost", () => {
    expect(applyFreshness(1, obs(), now)).toBeCloseTo(1.1, 10);
  });

  it("is multiplicative, so it works at RRF scale", () => {
    const s = 1 / 61;
    expect(applyFreshness(s, obs(), now)).toBeCloseTo(s * 1.1, 12);
  });

  it("recency fades linearly over 90 days, then only decay applies", () => {
    const halfWindow = applyFreshness(
      1,
      obs({ timestamp: now - 45 * DAY }),
      now,
    );
    const decay45 = 0.5 ** (45 / 180);
    expect(halfWindow).toBeCloseTo(1.05 * decay45, 10);
    const old = applyFreshness(1, obs({ timestamp: now - 180 * DAY }), now);
    expect(old).toBeCloseTo(0.5, 10);
  });

  it("uses the last use, not creation, for decay (search-time only)", () => {
    const used = applyFreshness(
      1,
      obs({ timestamp: now - 360 * DAY, lastUsedAt: now }),
      now,
    );
    expect(used).toBeCloseTo(1, 10); // no recency boost, no decay
  });

  it("applies a capped use bonus", () => {
    expect(applyFreshness(1, obs({ useCount: 1 }), now)).toBeCloseTo(
      1.1 * 1.05,
      10,
    );
    expect(applyFreshness(1, obs({ useCount: 1_000_000 }), now)).toBeCloseTo(
      1.1 * 1.2,
      10,
    );
  });

  it("weights by quality (default 1) with a 0.1 floor", () => {
    expect(applyFreshness(1, obs({ qualityScore: 0.5 }), now)).toBeCloseTo(
      0.55,
      10,
    );
    expect(applyFreshness(1, obs({ qualityScore: 0 }), now)).toBeCloseTo(
      0.11,
      10,
    );
  });

  it("demotes invalidated and superseded items", () => {
    expect(applyFreshness(1, obs({ invalidatedAt: now - 1 }), now)).toBeCloseTo(
      1.1 * 0.25,
      10,
    );
    expect(applyFreshness(1, obs({ supersededBy: 7 }), now)).toBeCloseTo(
      1.1 * 0.25,
      10,
    );
    // a future invalidation does not apply yet
    expect(
      applyFreshness(1, obs({ invalidatedAt: now + DAY }), now),
    ).toBeCloseTo(1.1, 10);
  });

  it("keeps today's ordering: newer beats older at equal relevance, quality reorders", () => {
    const fresh = applyFreshness(0.5, obs({ timestamp: now - DAY }), now);
    const stale = applyFreshness(0.5, obs({ timestamp: now - 60 * DAY }), now);
    expect(fresh).toBeGreaterThan(stale);
    const lowQ = applyFreshness(0.5, obs({ qualityScore: 0.2 }), now);
    expect(lowQ).toBeLessThan(stale);
  });

  it("accepts option overrides", () => {
    expect(FRESHNESS_DEFAULTS.halfLifeMs).toBe(180 * DAY);
    expect(
      applyFreshness(1, obs({ timestamp: now - 10 * DAY }), now, {
        halfLifeMs: 10 * DAY,
        maxRecencyBoost: 0,
      }),
    ).toBeCloseTo(0.5, 10);
  });
});
