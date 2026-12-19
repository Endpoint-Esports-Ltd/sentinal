/**
 * MaxScore pruning decisions (search-pruning plan, Task 5), no database.
 */
import { describe, expect, it } from "bun:test";
import {
  PRUNE_DF_RATIO,
  acceptPruned,
  bm25Idf,
  classifyTerms,
  dfSql,
  distinctTerms,
  pruneBound,
} from "./search-prune.js";
import { FILTER_O } from "./search-filter.js";
import { buildCandidateSql } from "./search-sql.js";

describe("distinctTerms", () => {
  it("should keep the statement's terms: valid, non-empty, first occurrence", () => {
    expect(distinctTerms(["deploy", "x-y", "", "cache", "deploy"])).toEqual([
      "deploy",
      "cache",
    ]);
  });
});

describe("dfSql", () => {
  it("should count every term in one pass over the rows matching any term", () => {
    const text = dfSql(3);
    // One aliased count per term ($6…$8), tsqueries built once.
    for (const i of [0, 1, 2]) expect(text).toContain(`AS d${i}`);
    expect(text).toContain("to_tsquery('simple', $8)");
    expect(text).not.toContain("$9");
    // The whole OR query ($5) restricts the scan, so GIN can serve it; no
    // per-term correlated subquery (each re-read the project: 218 ms/term).
    expect(text).toContain("to_tsquery('simple', $5)");
    expect(text).not.toContain("unnest(");
  });
});

describe("classifyTerms", () => {
  it("should split terms at the df ratio", () => {
    const n = 1000;
    const c = classifyTerms(["a", "b", "c"], [600, 10, PRUNE_DF_RATIO * n], n);
    expect(c).toEqual({ rare: ["b", "c"], common: ["a"] });
  });

  it("should not prune when a df exceeds N (drifted stats: idf < 0)", () => {
    expect(classifyTerms(["a", "b"], [1200, 10], 1000)).toBeNull();
  });

  it("should not prune without both rare and common terms", () => {
    expect(classifyTerms(["a", "b"], [600, 700], 1000)).toBeNull();
    expect(classifyTerms(["a", "b"], [1, 2], 1000)).toBeNull();
    expect(classifyTerms(["a"], [600], 1000)).toBeNull();
  });
});

describe("bm25Idf / pruneBound", () => {
  it("should match the SQL idf and bound common-only rows by 2.2/1.3 per term", () => {
    expect(bm25Idf(100, 10)).toBeCloseTo(Math.log(1 + 90.5 / 10.5), 12);
    const ub = pruneBound([bm25Idf(100, 60), bm25Idf(100, 70)]);
    expect(ub).toBeCloseTo(
      ((bm25Idf(100, 60) + bm25Idf(100, 70)) * 2.2) / 1.3,
      12,
    );
  });
});

describe("acceptPruned", () => {
  const pool = 200;
  it("should accept a full pool whose lowest score is strictly above the bound", () => {
    expect(acceptPruned({ rows: 200, low: 5, pool, bound: 4 })).toBe(true);
  });
  it("should refuse a pool that is not full", () => {
    expect(acceptPruned({ rows: 199, low: 50, pool, bound: 4 })).toBe(false);
  });
  it("should refuse a tie with the bound (an older excluded row would win)", () => {
    expect(acceptPruned({ rows: 200, low: 4, pool, bound: 4 })).toBe(false);
    expect(acceptPruned({ rows: 200, low: 4 + 5e-10, pool, bound: 4 })).toBe(
      false,
    );
    expect(acceptPruned({ rows: 200, low: null, pool, bound: 0 })).toBe(false);
  });
});

describe("buildCandidateSql (pruned)", () => {
  it("should match rare terms only and take df from the exact counts", () => {
    const text = buildCandidateSql({ vector: "hnsw", fts: true, prune: true });
    expect(text).toContain("to_tsquery('simple', $11)");
    expect(text).toContain("unnest($12::text[], $13::bigint[])");
    expect(text).not.toContain("FROM m GROUP BY t");
    expect(text).toContain("AS pool_rows");
    expect(text).toContain("AS pool_low");
    // N is the one the bound was computed with ($14), not a re-read of
    // projects in a later snapshot (READ COMMITTED).
    expect(text).toContain("$14::float8 AS n");
  });

  it("should share the candidate filters with the df count", () => {
    expect(dfSql(2)).toContain(FILTER_O);
    expect(buildCandidateSql({ vector: "none", fts: true })).toContain(
      FILTER_O,
    );
  });

  it("should leave the unpruned statement as it was", () => {
    const text = buildCandidateSql({ vector: "hnsw", fts: true });
    expect(text).not.toContain("$11");
    expect(text).toContain("FROM m GROUP BY t");
  });
});
