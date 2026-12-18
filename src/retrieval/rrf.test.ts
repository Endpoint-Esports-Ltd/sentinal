import { describe, expect, it } from "bun:test";
import { rrf } from "./rrf.js";

describe("rrf", () => {
  it("sums 1/(k + rank) across lists with k=60 by default", () => {
    const out = rrf([
      [1, 2, 3],
      [3, 1],
    ]);
    expect(out.map((x) => x.id)).toEqual([1, 3, 2]);
    expect(out[0]!.score).toBeCloseTo(1 / 61 + 1 / 62, 12);
    expect(out[1]!.score).toBeCloseTo(1 / 63 + 1 / 61, 12);
    expect(out[2]!.score).toBeCloseTo(1 / 62, 12);
  });

  it("applies per-list weights and a custom k", () => {
    const out = rrf([[1], [2]], { k: 10, weights: [1, 2] });
    expect(out.map((x) => x.id)).toEqual([2, 1]);
    expect(out[0]!.score).toBeCloseTo(2 / 11, 12);
  });

  it("breaks ties by first appearance and counts an id once per list", () => {
    const out = rrf([
      ["a", "b"],
      ["b", "a"],
    ]);
    expect(out.map((x) => x.id)).toEqual(["a", "b"]);
    expect(rrf([["x", "x"]])[0]!.score).toBeCloseTo(1 / 61, 12);
  });

  it("returns [] for no lists", () => {
    expect(rrf([])).toEqual([]);
  });
});
