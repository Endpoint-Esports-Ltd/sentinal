import { describe, expect, it } from "bun:test";
import { queryMetrics, sessionRecall, summarize } from "./metrics.js";

describe("queryMetrics", () => {
  it("computes R@5, R@10, MRR@10 and nDCG@10 with gain 2^g−1", () => {
    // relevant: 1 (grade 2), 2 (grade 1); ranked: 9, 2, 1
    const m = queryMetrics([9, 2, 1], { "1": 2, "2": 1 });
    expect(m.r5).toBe(1);
    expect(m.r10).toBe(1);
    expect(m.mrr).toBe(0.5);
    const dcg = 1 / Math.log2(3) + 3 / Math.log2(4);
    const idcg = 3 / Math.log2(2) + 1 / Math.log2(3);
    expect(m.ndcg).toBeCloseTo(dcg / idcg, 12);
  });

  it("recall divides by min(|rel|, k)", () => {
    const rel = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [String(i + 1), 1]),
    );
    const m = queryMetrics([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], rel);
    expect(m.r5).toBe(1);
    expect(m.r10).toBe(1);
  });

  it("scores zero for no hits and only looks at the top 10", () => {
    const m = queryMetrics([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 1], { "1": 2 });
    expect(m).toEqual({ r5: 0, r10: 0, mrr: 0, ndcg: 0 });
  });

  it("ignores duplicate ids in a ranking", () => {
    const m = queryMetrics([1, 1, 2], { "1": 1, "2": 1 });
    expect(m.r5).toBe(1);
  });
});

describe("summarize", () => {
  it("averages per set, and 'all' = A+B+C (D reported separately)", () => {
    const s = summarize([
      { qid: "a", set: "A", r5: 1, r10: 1, mrr: 1, ndcg: 1 },
      { qid: "b", set: "B", r5: 0, r10: 0, mrr: 0, ndcg: 0 },
      { qid: "d", set: "D", r5: 1, r10: 1, mrr: 1, ndcg: 1 },
    ]);
    expect(s.A!.ndcg).toBe(1);
    expect(s.B!.ndcg).toBe(0);
    expect(s.all!.ndcg).toBe(0.5);
    expect(s.all!.n).toBe(2);
    expect(s.D!.n).toBe(1);
    expect(s.C).toBeUndefined();
  });
});

describe("sessionRecall", () => {
  it("is the share of relevant ids present in the packed context", () => {
    expect(sessionRecall([1, 2, 3], { "2": 1, "4": 1 })).toBe(0.5);
    expect(sessionRecall([], {})).toBe(0);
  });
});
