/**
 * `src/memory/search/freshness.ts` is a thin adapter over the retrieval
 * core's multiplicative freshness (Phase 10), shared by the hybrid and the
 * FTS-only paths, plus the positional base score both keyword paths use.
 */

import { describe, it, expect } from "bun:test";
import { applyFreshness as coreFreshness } from "../../retrieval/freshness.js";
import type { Observation } from "../types.js";
import {
  applyFreshness,
  keywordBaseScore,
  LOCAL_FRESHNESS,
} from "./freshness.js";

const DAY = 86_400_000;
const NOW = 1_800_000_000_000;

function obs(overrides: Partial<Observation> = {}): Observation {
  return {
    id: 1,
    sessionId: "s",
    projectPath: "/p",
    timestamp: NOW - DAY,
    type: "decision",
    title: "t",
    content: "c",
    filePaths: [],
    tags: [],
    metadata: {},
    qualityScore: 1,
    ...overrides,
  };
}

describe("applyFreshness (adapter over the core)", () => {
  it("equals the core formula with the local profile", () => {
    const o = obs({
      qualityScore: 0.6,
      useCount: 3,
      lastUsedAt: NOW - 2 * DAY,
    });
    expect(applyFreshness(0.03, o, NOW)).toBe(
      coreFreshness(0.03, o, NOW, LOCAL_FRESHNESS),
    );
  });

  it("is a tie-breaker: age and use never reorder adjacent keyword ranks", () => {
    // rank 0, a year old, never used vs rank 1, brand new, used 100 times
    const oldTop = applyFreshness(
      keywordBaseScore(0),
      obs({ timestamp: NOW - 365 * DAY }),
      NOW,
    );
    const newSecond = applyFreshness(
      keywordBaseScore(1),
      obs({ timestamp: NOW, useCount: 100, lastUsedAt: NOW }),
      NOW,
    );
    expect(oldTop).toBeGreaterThan(newSecond);
    // …but exact ties go to the fresher row
    expect(applyFreshness(0.02, obs({ timestamp: NOW }), NOW)).toBeGreaterThan(
      applyFreshness(0.02, obs({ timestamp: NOW - 60 * DAY }), NOW),
    );
  });

  it("is multiplicative: a zero base stays zero", () => {
    expect(applyFreshness(0, obs(), NOW)).toBe(0);
  });

  it("ranks a fresher, higher-quality observation above a stale one at equal base", () => {
    const fresh = applyFreshness(0.02, obs(), NOW);
    const stale = applyFreshness(
      0.02,
      obs({ timestamp: NOW - 300 * DAY, qualityScore: 0.3 }),
      NOW,
    );
    expect(fresh).toBeGreaterThan(stale);
  });

  it("demotes invalidated and superseded observations", () => {
    const ok = applyFreshness(0.02, obs(), NOW);
    expect(applyFreshness(0.02, obs({ supersededBy: 9 }), NOW)).toBeLessThan(
      ok,
    );
    expect(
      applyFreshness(0.02, obs({ invalidatedAt: NOW - 1 }), NOW),
    ).toBeLessThan(ok);
  });
});

describe("keywordBaseScore", () => {
  it("is the RRF score of a single keyword list (k = 60)", () => {
    expect(keywordBaseScore(0)).toBeCloseTo(1 / 61, 10);
    expect(keywordBaseScore(9)).toBeCloseTo(1 / 70, 10);
  });
});
