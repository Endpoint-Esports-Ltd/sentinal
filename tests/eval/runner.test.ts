import { describe, expect, it } from "bun:test";
import { join, resolve } from "node:path";
import {
  assertBaselineCorpus,
  AGAINST_TOLERANCE,
  baselineFromResult,
  compareAdapters,
  compareToBaseline,
  runEval,
} from "./runner.js";
import type { EvalCorpus, RetrievalAdapter } from "./types.js";

const corpus: EvalCorpus = {
  name: "tiny",
  version: 1,
  observations: [1, 2, 3, 4].map((id) => ({
    id,
    type: "decision",
    title: `t${id}`,
    content: `c${id}`,
    filePaths: [],
    tags: [],
    timestamp: 0,
  })),
  queries: [
    { qid: "A1", set: "A", query: "one", rel: { "1": 2 } },
    { qid: "A2", set: "A", query: "two", rel: { "2": 2 } },
    { qid: "B1", set: "B", query: "three", rel: { "3": 1 } },
    { qid: "C1", set: "C", query: "four", rel: { "4": 2 } },
    { qid: "D1", set: "D", query: "uno", rel: { "1": 2 } },
  ],
  sessions: [
    {
      sid: "S1",
      now: 0,
      context: { branch: "b", changedFiles: [] },
      rel: { "1": 1, "2": 1 },
    },
  ],
};

/** Adapter that ranks the expected doc at `rank` (1-based) for every query. */
function adapter(rank: (qid: string) => number): RetrievalAdapter {
  const byQuery = new Map(corpus.queries.map((q) => [q.query, q]));
  return {
    name: "fake",
    async index() {},
    async search(query, k) {
      const q = byQuery.get(query)!;
      const target = Number(Object.keys(q.rel)[0]);
      const others = [1, 2, 3, 4].filter((x) => x !== target);
      const r = rank(q.qid);
      const out = [...others];
      if (r > 0) out.splice(r - 1, 0, target);
      return out.slice(0, k);
    },
    async sessionContext(_c, _budget, { diversify }) {
      return diversify
        ? { ids: [1, 2], tokens: 40 }
        : { ids: [1, 3], tokens: 30 };
    },
  };
}

describe("runEval", () => {
  it("scores every query, summarizes by set and measures session context both ways", async () => {
    const r = await runEval({ corpus, adapter: adapter(() => 1) });
    expect(r.adapter).toBe("fake");
    expect(r.corpus).toBe("tiny");
    expect(r.perQuery).toHaveLength(5);
    expect(r.summary.all!.ndcg).toBe(1);
    expect(r.summary.D!.n).toBe(1);
    expect(r.sessions!.plain.recall).toBe(0.5);
    expect(r.sessions!.diversified.recall).toBe(1);
    expect(r.sessions!.plain.tokens).toBe(30);
    expect(r.sessions!.diversifyDelta.mean).toBe(0.5);
    // never any query or observation text in a result
    expect(JSON.stringify(r)).not.toContain("three");
  });
});

describe("compareToBaseline / gate", () => {
  it("passes when nothing regressed", async () => {
    const base = baselineFromResult(
      await runEval({ corpus, adapter: adapter(() => 1) }),
    );
    const cur = await runEval({ corpus, adapter: adapter(() => 1) });
    const cmp = compareToBaseline(cur, base);
    expect(cmp.pass).toBe(true);
    expect(cmp.categories.all!.d).toBe(0);
  });

  it("fails on a large, significant drop", async () => {
    const big: EvalCorpus = {
      ...corpus,
      queries: Array.from({ length: 30 }, (_, i) => ({
        qid: `A${i}`,
        set: "A" as const,
        query: `q${i}`,
        rel: { "1": 2 },
      })),
    };
    const mk = (r: number): RetrievalAdapter => ({
      name: "fake",
      async index() {},
      async search() {
        return r === 1 ? [1, 2, 3] : [2, 3, 4];
      },
    });
    const base = baselineFromResult(
      await runEval({ corpus: big, adapter: mk(1) }),
    );
    const cur = await runEval({ corpus: big, adapter: mk(0) });
    const cmp = compareToBaseline(cur, base, { maxDrop: 0.03 });
    expect(cmp.pass).toBe(false);
    expect(cmp.categories.A!.regressed).toBe(true);
  });

  it("fails when baseline queries are missing from the run", async () => {
    const base = baselineFromResult(
      await runEval({ corpus, adapter: adapter(() => 1) }),
    );
    const cur = await runEval({
      corpus: { ...corpus, queries: corpus.queries.slice(1) },
      adapter: adapter(() => 1),
    });
    const cmp = compareToBaseline(cur, base);
    expect(cmp.missing).toEqual(["A1"]);
    expect(cmp.pass).toBe(false);
  });

  it("tolerates a drop within maxDrop", async () => {
    const base = baselineFromResult(
      await runEval({ corpus, adapter: adapter(() => 1) }),
    );
    // one of 5 queries moves from rank 1 to rank 2 → all-nDCG drops ~0.12
    const cur = await runEval({
      corpus,
      adapter: adapter((q) => (q === "B1" ? 2 : 1)),
    });
    expect(compareToBaseline(cur, base, { maxDrop: 0.5 }).pass).toBe(true);
  });

  it("baselines hold ids and numbers only", async () => {
    const base = baselineFromResult(
      await runEval({ corpus, adapter: adapter(() => 1) }),
    );
    const json = JSON.stringify(base);
    for (const text of ["one", "two", "three", "four", "uno", "c1", "t1"]) {
      expect(json).not.toContain(`"${text}"`);
    }
    expect(base.perQuery[0]).toEqual({
      qid: "A1",
      set: "A",
      r5: 1,
      r10: 1,
      mrr: 1,
      ndcg: 1,
    });
  });
});

describe("assertBaselineCorpus", () => {
  const evalDir = resolve(import.meta.dir);
  it("allows corpora under tests/eval/fixtures only", () => {
    expect(() =>
      assertBaselineCorpus(join(evalDir, "fixtures", "synthetic-v1.json")),
    ).not.toThrow();
    expect(() => assertBaselineCorpus("/tmp/private.json")).toThrow(/fixtures/);
    expect(() =>
      assertBaselineCorpus(join(evalDir, "fixtures", "..", "x.json")),
    ).toThrow(/fixtures/);
  });
});

describe("compareAdapters (--against gate)", () => {
  it("passes when the adapter ties the reference in every category", async () => {
    const ref = await runEval({ corpus, adapter: adapter(() => 1) });
    const cur = await runEval({ corpus, adapter: adapter(() => 1) });
    const cmp = compareAdapters(cur, ref);
    expect(cmp.pass).toBe(true);
    expect(cmp.tolerance).toBe(AGAINST_TOLERANCE);
    expect(Object.keys(cmp.categories)).toEqual(["A", "B", "C", "D", "all"]);
  });

  it("fails when one category loses by more than the tolerance, even without significance", async () => {
    const ref = await runEval({ corpus, adapter: adapter(() => 1) });
    // B1 alone drops to rank 2: one query, no significant CI, still a loss.
    const cur = await runEval({
      corpus,
      adapter: adapter((qid) => (qid === "B1" ? 2 : 1)),
    });
    const cmp = compareAdapters(cur, ref);
    expect(cmp.categories.B!.d).toBeLessThan(-AGAINST_TOLERANCE);
    expect(cmp.categories.B!.regressed).toBe(true);
    expect(cmp.categories.A!.regressed).toBe(false);
    expect(cmp.pass).toBe(false);
  });

  it("passes when the adapter beats the reference", async () => {
    const ref = await runEval({ corpus, adapter: adapter(() => 3) });
    const cur = await runEval({ corpus, adapter: adapter(() => 1) });
    expect(compareAdapters(cur, ref).pass).toBe(true);
  });
});
