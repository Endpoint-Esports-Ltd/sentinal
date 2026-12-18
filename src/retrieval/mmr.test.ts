import { describe, expect, it } from "bun:test";
import { mmr } from "./mmr.js";

const v = (...xs: number[]) => {
  const n = Math.hypot(...xs) || 1;
  return Float32Array.from(xs.map((x) => x / n));
};

describe("mmr", () => {
  const candidates = [
    { id: "a", score: 1.0, vector: v(1, 0) },
    { id: "a2", score: 0.95, vector: v(1, 0.01) },
    { id: "b", score: 0.9, vector: v(0, 1) },
  ];

  it("picks the most relevant first, then trades relevance for diversity", () => {
    expect(mmr(candidates, { lambda: 0.5, k: 2 }).map((c) => c.id)).toEqual([
      "a",
      "b",
    ]);
  });

  it("with lambda=1 keeps the relevance order", () => {
    expect(mmr(candidates, { lambda: 1, k: 3 }).map((c) => c.id)).toEqual([
      "a",
      "a2",
      "b",
    ]);
  });

  it("keeps candidates without vectors in relevance order (no redundancy term)", () => {
    const out = mmr(
      [
        { id: 1, score: 2 },
        { id: 2, score: 1 },
      ],
      { lambda: 0.7, k: 5 },
    );
    expect(out.map((c) => c.id)).toEqual([1, 2]);
  });

  it("handles empty input and equal scores", () => {
    expect(mmr([], { k: 3 })).toEqual([]);
    expect(
      mmr(
        [
          { id: 1, score: 1 },
          { id: 2, score: 1 },
        ],
        {},
      ).map((c) => c.id),
    ).toEqual([1, 2]);
  });
});
