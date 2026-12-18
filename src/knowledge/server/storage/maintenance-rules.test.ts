import { describe, expect, it } from "bun:test";
import {
  DECAY_PERIOD_MS,
  DECAY_RATES,
  DEFAULT_PRUNE_THRESHOLD,
  MIN_QUALITY,
  qualityBucket,
} from "./maintenance-rules.js";

describe("maintenance rules", () => {
  it("should mirror the local decayQualityScores constants", () => {
    expect(DECAY_RATES).toEqual({
      decision: 0.95,
      discovery: 0.9,
      pattern: 0.85,
      fix: 0.8,
      error: 0.75,
    });
    expect(MIN_QUALITY).toBe(0.1);
    expect(DECAY_PERIOD_MS).toBe(30 * 86_400_000);
    expect(DEFAULT_PRUNE_THRESHOLD).toBe(0.15);
  });

  it("should bucket quality scores in fifths", () => {
    expect(qualityBucket(0)).toBe("0.0-0.2");
    expect(qualityBucket(0.2)).toBe("0.2-0.4");
    expect(qualityBucket(0.79)).toBe("0.6-0.8");
    expect(qualityBucket(1)).toBe("0.8-1.0");
  });
});
