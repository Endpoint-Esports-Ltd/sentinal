import { describe, expect, it } from "bun:test";
import {
  canaryReport,
  parseCanaryTargets,
  runCanaryTargets,
  startCanaryInterval,
} from "./canary-schedule.js";
import { createServerMetrics } from "./metrics.js";
import { createEmbedQueue } from "./embed/queue.js";
import { createMemoryStorage } from "./storage/memory.js";
import { input } from "./storage/contract.js";
import { createFakeEmbedder } from "./testing/fake-embedder.js";

const PID = "pid1_" + "c".repeat(64);
const PID2 = "pid1_" + "d".repeat(64);

describe("parseCanaryTargets", () => {
  it("should parse comma-separated tenant/project pairs", () => {
    expect(parseCanaryTargets(` t1/${PID} , t2/${PID2}`)).toEqual([
      { tenantId: "t1", projectId: PID },
      { tenantId: "t2", projectId: PID2 },
    ]);
    expect(parseCanaryTargets("")).toEqual([]);
  });

  it("should reject malformed entries", () => {
    expect(() => parseCanaryTargets("t1")).toThrow();
    expect(() => parseCanaryTargets("t1/not-a-project")).toThrow();
    expect(() => parseCanaryTargets(`/${PID}`)).toThrow();
  });
});

async function seeded() {
  const storage = createMemoryStorage();
  const embedder = createFakeEmbedder();
  const ps = {
    tenantId: "t1",
    subject: "alice",
    projectId: PID,
    namespace: "default",
  };
  await storage.ensureTenant(ps);
  await storage.assign(ps, PID, "default");
  for (let i = 0; i < 3; i++) {
    await storage.createObservation(
      ps,
      input({ title: `row ${i}`, visibility: "team" }),
    );
  }
  await storage.createObservation(
    ps,
    input({ title: "alice private", visibility: "private" }),
  );
  await createEmbedQueue({ storage, embedder }).drainOnce();
  return { storage, embedder };
}

describe("runCanaryTargets", () => {
  it("should run each assigned target as the canary subject (team rows only)", async () => {
    const { storage, embedder } = await seeded();
    const metrics = createServerMetrics();
    const r = await runCanaryTargets({
      storage,
      embedder,
      targets: [{ tenantId: "t1", projectId: PID }],
      metrics,
    });
    expect(r.pass).toBe(true);
    expect(r.results).toEqual([
      {
        tenantId: "t1",
        projectId: PID,
        result: {
          recallAt10: 1,
          queries: 3,
          threshold: 0.95,
          pass: true,
          plan: "exact",
        },
      },
    ]);
    expect(metrics.registry.render()).toContain("sentinal_recall_canary 1\n");
  });

  it("should fail on an unassigned target without naming it in metrics", async () => {
    const { storage, embedder } = await seeded();
    const metrics = createServerMetrics();
    const r = await runCanaryTargets({
      storage,
      embedder,
      targets: [
        { tenantId: "t1", projectId: PID },
        { tenantId: "t1", projectId: PID2 },
      ],
      metrics,
    });
    expect(r.pass).toBe(false);
    expect(r.results[1]).toEqual({
      tenantId: "t1",
      projectId: PID2,
      error: "project is not assigned",
    });
    const text = metrics.registry.render();
    expect(text).toContain("sentinal_recall_canary_pass 0\n");
    expect(text).not.toContain(PID2);
  });
});

describe("startCanaryInterval", () => {
  it("should not schedule anything at interval 0", () => {
    let runs = 0;
    const stop = startCanaryInterval(0, async () => {
      runs += 1;
    });
    stop();
    expect(runs).toBe(0);
  });

  it("should run on the interval, never overlapping, until stopped", async () => {
    let runs = 0;
    let active = 0;
    let maxActive = 0;
    const stop = startCanaryInterval(5, async () => {
      runs += 1;
      active += 1;
      maxActive = Math.max(maxActive, active);
      await Bun.sleep(12);
      active -= 1;
    });
    await Bun.sleep(60);
    stop();
    const after = runs;
    await Bun.sleep(30);
    expect(runs).toBeGreaterThanOrEqual(2);
    expect(runs).toBe(after);
    expect(maxActive).toBe(1);
  });
});

describe("canaryReport", () => {
  it("should print one line per target and exit 1 unless every target passed", () => {
    const ok = {
      tenantId: "t1",
      projectId: PID,
      result: {
        recallAt10: 0.97,
        queries: 20,
        threshold: 0.95,
        pass: true,
        plan: "hnsw" as const,
      },
    };
    expect(canaryReport({ pass: true, results: [ok] })).toEqual({
      code: 0,
      lines: [`PASS t1/${PID} recall@10 0.970 (20 queries, hnsw)`],
    });
    const low = {
      ...ok,
      result: { ...ok.result, recallAt10: 0.9, pass: false },
    };
    const err = { tenantId: "t2", projectId: PID2, error: "boom" };
    expect(canaryReport({ pass: false, results: [low, err] })).toEqual({
      code: 1,
      lines: [
        `FAIL t1/${PID} recall@10 0.900 (20 queries, hnsw)`,
        `FAIL t2/${PID2} boom`,
      ],
    });
    expect(canaryReport({ pass: false, results: [] }).code).toBe(1);
  });
});
