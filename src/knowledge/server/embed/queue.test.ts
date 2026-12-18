import { describe, expect, it } from "bun:test";
import { newUuidV7 } from "../../protocol/index.js";
import { createMemoryStorage } from "../storage/memory.js";
import { MAX_EMBED_ATTEMPTS, type ProjectScope } from "../storage/types.js";
import { createFakeEmbedder } from "../testing/fake-embedder.js";
import { createEmbedQueue } from "./queue.js";

const PID = "pid1_" + "a".repeat(64);

async function setup(n: number) {
  let t = Date.now();
  const storage = createMemoryStorage({ now: () => t });
  const ps: ProjectScope = {
    tenantId: "t1",
    subject: "alice",
    projectId: PID,
    namespace: "default",
  };
  await storage.ensureTenant(ps);
  await storage.assign(ps, PID, "default");
  for (let i = 0; i < n; i++) {
    await storage.createObservation(ps, {
      uid: newUuidV7(),
      sessionId: "s",
      type: "decision",
      title: `parseConfig decision ${i}`,
      content: "readSidecarPort",
      filePaths: [],
      tags: [],
      metadata: {},
      timestamp: t,
      visibility: i % 2 ? "private" : "team",
    });
  }
  return { storage, ps, advance: (ms: number) => (t += ms) };
}

describe("embed queue", () => {
  it("should embed every pending row, private ones included", async () => {
    const { storage, ps } = await setup(5);
    const q = createEmbedQueue({
      storage,
      embedder: createFakeEmbedder(),
      pollMs: 60_000,
    });
    expect(await q.drainOnce()).toBe(5);
    expect(await storage.pendingEmbeddings(ps)).toBe(0);
    const c = await storage.searchCandidates(ps, {
      queryVector: (
        await createFakeEmbedder().embedQueries(["parseConfig"])
      )[0]!,
      terms: [],
      modelId: "fake|fp32|384",
      limit: 10,
    });
    expect(c.vector.length).toBe(5);
  });

  it("should retry a failing embed and stop after the attempt cap", async () => {
    const { storage, ps } = await setup(1);
    const inner = createFakeEmbedder();
    let calls = 0;
    const failing = {
      ...inner,
      embedDocuments: async () => {
        calls++;
        throw new Error("boom");
      },
    };
    const q = createEmbedQueue({ storage, embedder: failing, pollMs: 60_000 });
    for (let i = 0; i < MAX_EMBED_ATTEMPTS + 2; i++) await q.drainOnce();
    expect(calls).toBe(MAX_EMBED_ATTEMPTS);
    expect(await storage.pendingEmbeddings(ps)).toBe(1);
  });

  it("should redact credentials from embed failures", async () => {
    const { storage } = await setup(1);
    const logs: string[] = [];
    const failures: string[] = [];
    const leaky = {
      ...createFakeEmbedder(),
      embedDocuments: async () => {
        throw new Error("fetch postgres://app:hunter2@db/k failed");
      },
    };
    const spy = {
      ...storage,
      failEmbedJob: (...a: Parameters<typeof storage.failEmbedJob>) => {
        failures.push(a[2]);
        return storage.failEmbedJob(...a);
      },
    };
    const q = createEmbedQueue({
      storage: spy,
      embedder: leaky,
      pollMs: 60_000,
      log: (m) => logs.push(m),
    });
    await q.drainOnce();
    expect([...logs, ...failures].join("\n")).toContain("[REDACTED]@db");
    expect([...logs, ...failures].join("\n")).not.toContain("hunter2");
  });

  it("should drain on wake() without waiting for the poll", async () => {
    const { storage, ps } = await setup(2);
    const q = createEmbedQueue({
      storage,
      embedder: createFakeEmbedder(),
      pollMs: 60_000,
    });
    q.start();
    q.wake();
    for (let i = 0; i < 50 && (await storage.pendingEmbeddings(ps)) > 0; i++) {
      await Bun.sleep(5);
    }
    await q.stop();
    expect(await storage.pendingEmbeddings(ps)).toBe(0);
  });

  it("should finish the current batch on stop()", async () => {
    const { storage, ps } = await setup(3);
    const q = createEmbedQueue({
      storage,
      embedder: createFakeEmbedder(),
      pollMs: 60_000,
    });
    q.start();
    await q.stop();
    // start() drains immediately; stop() waits for that batch.
    expect(await storage.pendingEmbeddings(ps)).toBe(0);
  });
});
