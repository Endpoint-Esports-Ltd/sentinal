import { describe, expect, it } from "bun:test";
import { createMemoryStorage } from "../storage/memory.js";
import { createFakeEmbedder } from "../testing/fake-embedder.js";
import { EVAL_PROJECT_ID, createServerAdapter } from "./server-adapter.js";

const T0 = Date.UTC(2026, 10, 1);

const corpus = [
  {
    id: 101,
    type: "decision",
    title: "Sidecar socket retry falls back to HTTP",
    content: "readSidecarPort reads the port file when the socket is gone",
    filePaths: ["src/sidecar/client.ts"],
    tags: ["sidecar"],
    timestamp: T0,
  },
  {
    id: 102,
    type: "fix",
    title: "Worktree slot pool keyed by project",
    content: "slots are allocated per canonical project",
    filePaths: ["src/worktree/slots.ts"],
    tags: [],
    timestamp: T0 + 1000,
  },
];

describe("server eval adapter", () => {
  it("should index through storage, drain the queue and map ids back", async () => {
    const storage = createMemoryStorage();
    const a = createServerAdapter({ storage, embedder: createFakeEmbedder() });
    await a.index(corpus);
    expect((await a.search("readSidecarPort", 5))[0]).toBe(101);
    const ids = await a.search("worktree slot pool", 2);
    expect(ids[0]).toBe(102);
    const ctx = await a.sessionContext!(
      {
        sid: "s1",
        now: T0 + 5000,
        context: {
          branch: "fix/sidecar-retry",
          changedFiles: ["src/sidecar/client.ts"],
        },
        rel: {},
      },
      500,
      { diversify: false },
    );
    expect(ctx.ids).toContain(101);
    expect(ctx.tokens).toBeGreaterThan(0);
    await a.close!();
  });

  it("should replay a session at its own time: later rows are invisible", async () => {
    const storage = createMemoryStorage();
    const a = createServerAdapter({ storage, embedder: createFakeEmbedder() });
    await a.index(corpus);
    // Between the two rows (like local-sidecar's \`before: now\`): the
    // worktree row is in the session's future, even though it matches
    // the changed file, the branch and is the most recent row.
    const ctx = await a.sessionContext!(
      {
        sid: "s2",
        now: T0 + 500,
        context: {
          branch: "fix/worktree-slot-pool",
          changedFiles: ["src/worktree/slots.ts"],
        },
        rel: {},
      },
      500,
      { diversify: false },
    );
    expect(ctx.ids).toEqual([101]);
    // Search is not replayed: the query sets have no time.
    expect(await a.search("worktree slot pool", 2)).toContain(102);
    await a.close!();
  });

  it("should rank by the keyword list alone with component fts (no embedding)", async () => {
    const storage = createMemoryStorage();
    const a = createServerAdapter({
      storage,
      embedder: createFakeEmbedder(),
      component: "fts",
    });
    await a.index(corpus);
    expect(await a.search("readSidecarPort", 5)).toEqual([101]);
    expect(await a.search("zzzunmatched", 5)).toEqual([]);
    await a.close!();
  });

  it("should shift timestamps so the newest row is one day old", async () => {
    const storage = createMemoryStorage();
    const before = Date.now();
    const a = createServerAdapter({
      storage,
      embedder: createFakeEmbedder(),
      tenantId: "shift",
    });
    await a.index(corpus);
    const ps = {
      tenantId: "shift",
      subject: "eval",
      projectId: EVAL_PROJECT_ID,
      namespace: "default",
    };
    const rows = await storage.timeline(ps, { before: 10, after: 0 });
    const newest = Math.max(...rows.map((r) => r.timestamp));
    const oldest = Math.min(...rows.map((r) => r.timestamp));
    expect(newest).toBeGreaterThanOrEqual(before - 86_400_000);
    expect(newest).toBeLessThanOrEqual(Date.now() - 86_400_000);
    expect(newest - oldest).toBe(1000);
    await a.close!();
  });
});
