import { describe, expect, it } from "bun:test";
import { createMemoryStorage } from "../storage/memory.js";
import { createFakeEmbedder } from "../testing/fake-embedder.js";
import { createServerAdapter } from "./server-adapter.js";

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
});
