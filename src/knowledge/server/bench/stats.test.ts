import { describe, expect, it } from "bun:test";
import { percentiles } from "./stats.js";

describe("percentiles", () => {
  it("should report nearest-rank percentiles rounded to 0.1 ms", () => {
    const xs = Array.from({ length: 100 }, (_, i) => i + 1.04);
    expect(percentiles(xs)).toEqual({
      n: 100,
      p50: 50,
      p95: 95,
      p99: 99,
      max: 100,
    });
  });

  it("should not reorder its input and handle empty input", () => {
    const xs = [3, 1, 2];
    percentiles(xs);
    expect(xs).toEqual([3, 1, 2]);
    expect(percentiles([])).toEqual({ n: 0, p50: 0, p95: 0, p99: 0, max: 0 });
  });
});
