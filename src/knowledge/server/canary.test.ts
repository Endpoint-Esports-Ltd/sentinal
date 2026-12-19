import { describe, expect, it } from "bun:test";
import {
  CANARY_THRESHOLD,
  canarySample,
  recallAtK,
  runRecallCanary,
} from "./canary.js";
import { createServerMetrics } from "./metrics.js";
import type {
  Candidate,
  CandidateQuery,
  KnowledgeStorage,
  ProjectScope,
} from "./storage/types.js";
import { createFakeEmbedder } from "./testing/fake-embedder.js";

const ps: ProjectScope = {
  tenantId: "t1",
  subject: "admin",
  projectId: "pid1_" + "a".repeat(64),
  namespace: "default",
};

const cand = (id: number): Candidate =>
  ({ id, title: `row ${id}`, timestamp: id }) as unknown as Candidate;

/** Storage whose HNSW list misses `missPerQuery` of the exact top-10. */
function stubStorage(rows: number, missPerQuery: number) {
  const calls: CandidateQuery[] = [];
  const storage = {
    async recent(_ps: ProjectScope, n: number) {
      return Array.from({ length: Math.min(n, rows) }, (_, i) =>
        cand(rows - i),
      );
    },
    async searchCandidates(_ps: ProjectScope, q: CandidateQuery) {
      calls.push(q);
      const exact = Array.from({ length: q.limit }, (_, i) => cand(i + 1));
      const plan = q.forcePlan ?? "exact";
      const vector =
        plan === "hnsw"
          ? [
              ...exact.slice(0, q.limit - missPerQuery),
              ...Array.from({ length: missPerQuery }, (_, i) => cand(900 + i)),
            ]
          : exact;
      return { vector, fts: [], plan };
    },
  } as unknown as KnowledgeStorage;
  return { storage, calls };
}

describe("recallAtK", () => {
  it("should be the share of the exact top-k found by the other list", () => {
    expect(recallAtK([1, 2, 3, 4], [4, 3, 9, 1], 4)).toBe(0.75);
    expect(recallAtK([], [1], 10)).toBe(1);
    expect(recallAtK([1, 2, 3], [1, 2, 3, 4], 2)).toBe(1);
  });
});

describe("canarySample", () => {
  it("should pick evenly spaced titles by id, deterministically", () => {
    const rows = [5, 1, 9, 3, 7].map(cand);
    expect(canarySample(rows, 3).map((c) => c.id)).toEqual([1, 5, 9]);
    expect(canarySample(rows, 10).map((c) => c.id)).toEqual([1, 3, 5, 7, 9]);
    expect(canarySample([...rows].reverse(), 3).map((c) => c.id)).toEqual([
      1, 5, 9,
    ]);
  });
});

describe("runRecallCanary", () => {
  it("should compare forced HNSW with forced exact and pass at full recall", async () => {
    const { storage, calls } = stubStorage(100, 0);
    const metrics = createServerMetrics();
    let embedCalls = 0;
    const fake = createFakeEmbedder();
    const embedder = {
      ...fake,
      async embedQueries(t: readonly string[]) {
        embedCalls += 1;
        return fake.embedQueries(t);
      },
    };
    const warnings: string[] = [];
    const r = await runRecallCanary({
      storage,
      embedder,
      ps,
      metrics,
      log: (_l, msg) => warnings.push(msg),
      now: () => 1_700_000_000_000,
    });
    expect(r).toEqual({
      recallAt10: 1,
      queries: 20,
      threshold: CANARY_THRESHOLD,
      pass: true,
      plan: "exact",
    });
    expect(embedCalls).toBe(1);
    const forced = calls.filter((c) => c.forcePlan).map((c) => c.forcePlan);
    expect(forced.filter((p) => p === "hnsw")).toHaveLength(20);
    expect(forced.filter((p) => p === "exact")).toHaveLength(20);
    // Vector-only: no FTS terms in the canary queries.
    expect(calls.every((c) => c.terms.length === 0)).toBe(true);
    const text = metrics.registry.render();
    expect(text).toContain("sentinal_recall_canary 1\n");
    expect(text).toContain("sentinal_recall_canary_pass 1\n");
    expect(text).toContain(
      "sentinal_recall_canary_last_run_timestamp_seconds 1700000000\n",
    );
    expect(warnings).toEqual([]);
  });

  it("should fail, set the gauges and warn below the threshold", async () => {
    const { storage } = stubStorage(100, 1);
    const metrics = createServerMetrics();
    const logs: { level: string; msg: string; fields?: object }[] = [];
    const r = await runRecallCanary({
      storage,
      embedder: createFakeEmbedder(),
      ps,
      metrics,
      log: (level, msg, fields) => logs.push({ level, msg, fields }),
    });
    expect(r.recallAt10).toBeCloseTo(0.9, 10);
    expect(r.pass).toBe(false);
    const text = metrics.registry.render();
    expect(text).toContain("sentinal_recall_canary 0.9\n");
    expect(text).toContain("sentinal_recall_canary_pass 0\n");
    expect(logs).toHaveLength(1);
    expect(logs[0]!.level).toBe("warn");
    // Never the project id or titles in the log.
    expect(JSON.stringify(logs)).not.toContain(ps.projectId);
    expect(JSON.stringify(logs)).not.toContain("row ");
  });

  it("should pass trivially on an empty project", async () => {
    const { storage } = stubStorage(0, 0);
    const r = await runRecallCanary({
      storage,
      embedder: createFakeEmbedder(),
      ps,
    });
    expect(r).toMatchObject({ recallAt10: 1, queries: 0, pass: true });
  });
});
