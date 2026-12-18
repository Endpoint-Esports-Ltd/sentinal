import { describe, expect, it } from "bun:test";
import { lcg, pairedBootstrap } from "./bootstrap.js";

describe("lcg", () => {
  it("is deterministic per seed and in [0, 1)", () => {
    const a = lcg(1);
    const b = lcg(1);
    const xs = Array.from({ length: 100 }, () => a());
    expect(Array.from({ length: 100 }, () => b())).toEqual(xs);
    expect(xs.every((x) => x >= 0 && x < 1)).toBe(true);
  });
});

describe("pairedBootstrap", () => {
  it("is deterministic and brackets the mean difference", () => {
    const diffs = [0.1, 0.2, -0.05, 0.15, 0.0, 0.3, 0.05, 0.1];
    const a = pairedBootstrap(diffs);
    expect(pairedBootstrap(diffs)).toEqual(a);
    expect(a.mean).toBeCloseTo(0.10625, 10);
    expect(a.lo).toBeLessThanOrEqual(a.mean);
    expect(a.hi).toBeGreaterThanOrEqual(a.mean);
    expect(a.lo).toBeGreaterThan(0); // consistently positive
  });

  it("an all-zero difference has a zero-width interval", () => {
    expect(pairedBootstrap([0, 0, 0])).toEqual({ mean: 0, lo: 0, hi: 0 });
  });

  it("handles empty input", () => {
    expect(pairedBootstrap([])).toEqual({ mean: 0, lo: 0, hi: 0 });
  });
});
