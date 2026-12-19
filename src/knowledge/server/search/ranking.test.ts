import { describe, expect, it } from "bun:test";
import { LOCAL_FRESHNESS } from "../../../memory/search/freshness.js";
import type { Candidate } from "../storage/types.js";
import { SERVER_FRESHNESS, queryBoostKeys, rankCandidates } from "./ranking.js";

const NOW = Date.UTC(2026, 11, 18);
const DAY = 86_400_000;

function cand(id: number, over: Partial<Candidate> = {}): Candidate {
  return {
    id,
    uid: `u${id}`,
    type: "decision",
    title: `t${id}`,
    author: "a",
    visibility: "team",
    timestamp: NOW - DAY,
    filePaths: [],
    qualityScore: 1,
    lastUsedAt: null,
    useCount: 0,
    invalidatedAt: null,
    supersededBy: null,
    shared: false,
    entityMatch: false,
    ...over,
  };
}

const ids = (r: { id: number }[]) => r.map((x) => x.id);

describe("SERVER_FRESHNESS", () => {
  it("should equal the local tie-breaker profile", () => {
    expect(SERVER_FRESHNESS).toEqual(LOCAL_FRESHNESS);
  });

  it("should never reorder adjacent RRF ranks by age alone", () => {
    const vector = [
      cand(1, { timestamp: NOW - 300 * DAY }),
      cand(2, { timestamp: NOW }),
    ];
    const r = rankCandidates(
      { vector, fts: [] },
      { now: NOW, limit: 10, query: "how do we deploy" },
    );
    expect(ids(r)).toEqual([1, 2]);
  });

  it("should still demote invalidated rows", () => {
    const vector = [cand(1, { invalidatedAt: NOW - DAY }), cand(2)];
    const r = rankCandidates(
      { vector, fts: [] },
      { now: NOW, limit: 10, query: "x" },
    );
    expect(ids(r)).toEqual([2, 1]);
  });
});

describe("rankCandidates fusion weights", () => {
  // Vector prefers 1, keyword prefers 2.
  const lists = {
    vector: [cand(1), cand(2)],
    fts: [cand(2), cand(1)],
  };

  it("should let keywords lead identifier and error queries", () => {
    for (const q of ["createPgStorage", "error: ENOENT no such file"]) {
      const r = rankCandidates(lists, { now: NOW, limit: 10, query: q });
      expect(ids(r)).toEqual([2, 1]);
    }
  });

  it("should keep plain RRF for prose (first appearance breaks ties)", () => {
    const r = rankCandidates(lists, {
      now: NOW,
      limit: 10,
      query: "why postgres",
    });
    expect(ids(r)).toEqual([1, 2]);
  });
});

describe("rankCandidates entity handling", () => {
  // 3 is an entity match ranked last in both lists.
  const lists = {
    vector: [cand(1), cand(2), cand(3, { entityMatch: true })],
    fts: [cand(2), cand(1), cand(3, { entityMatch: true })],
  };

  it("should fuse entity matches as a third list in list mode", () => {
    const r = rankCandidates(lists, {
      now: NOW,
      limit: 10,
      query: "q",
      entityMode: "list",
      freshness: false,
    });
    expect(r[0]!.id).toBe(3);
  });

  it("should multiply by 1.25 in boost mode", () => {
    const r = rankCandidates(lists, {
      now: NOW,
      limit: 10,
      query: "q",
      entityMode: "boost",
      freshness: false,
    });
    expect(r[0]!.id).toBe(3);
    const base = 1 / 63 + 1 / 63;
    expect(r[0]!.score).toBeCloseTo(base * 1.25, 10);
  });
});

describe("queryBoostKeys", () => {
  it("should add path-like query tokens to the caller's files", () => {
    const keys = queryBoostKeys("why does src/a/b.ts fail in `pg.ts`?", [
      "x/y.ts",
    ]);
    expect(keys).toContain("file:x/y.ts");
    expect(keys).toContain("file:src/a/b.ts");
    expect(keys.some((k) => k.includes("pg.ts"))).toBe(true);
    expect(queryBoostKeys("version 1.2.3", undefined)).toEqual([]);
  });
});
