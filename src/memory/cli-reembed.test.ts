/**
 * `sentinal memory reembed [--status]` (Phase 10 Task 6).
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { MemoryStore } from "./store.js";
import type { Observation } from "./types.js";
import type { VectorStore } from "./vector-store.js";
import { CURRENT_VECTOR_MODEL } from "./reembed-status.js";
import { runReembedCommand } from "./cli-reembed.js";
import { parseArgs } from "./cli.js";

let store: MemoryStore;
beforeEach(() => {
  store = new MemoryStore(":memory:");
  for (let i = 0; i < 3; i++) {
    store.insertObservation({
      sessionId: "s",
      projectPath: "/p",
      timestamp: 1_700_000_000_000 + i,
      type: "decision",
      title: `t${i}`,
      content: "c",
      filePaths: [],
      tags: [],
      metadata: {},
    });
  }
});
afterEach(() => {
  store.close();
  process.exitCode = 0; // refusals set 1; never leak it into the runner
});

const stub = (available = true) =>
  ({
    isAvailable: () => available,
    modelKey: CURRENT_VECTOR_MODEL,
    initialize: async () => {},
    indexObservation: async (o: Observation) => {
      store
        .getRawDb()
        .prepare("INSERT INTO observation_vector_meta VALUES (?, ?, 1, ?)")
        .run(o.id, CURRENT_VECTOR_MODEL, Date.now());
      return 1;
    },
  }) as unknown as VectorStore;

describe("runReembedCommand", () => {
  it("--status reports partial coverage without embedding anything", async () => {
    let created = false;
    const out = await runReembedCommand(parseArgs(["reembed", "--status"]), {
      store,
      createVectorStore: () => {
        created = true;
        return stub();
      },
    });
    expect(out).toContain("PARTIAL");
    expect(out).toContain("0 of 3");
    expect(out).toContain(`model: ${CURRENT_VECTOR_MODEL}`);
    expect(out).toContain("coverage: 0/3 (0%)");
    expect(out).toContain("legacy v1 vectors: 0");
    expect(created).toBe(false);
  });

  it("embeds every missing observation and reports complete coverage", async () => {
    const logs: string[] = [];
    const out = await runReembedCommand(parseArgs(["reembed"]), {
      store,
      createVectorStore: () => stub(),
      log: (m) => logs.push(m),
      delayMs: 0,
    });
    expect(out).toContain("indexed 3 of 3");
    expect(out).toContain("complete");
    expect(out).not.toContain("PARTIAL");
  });

  it("refuses when SENTINAL_DISABLE_VECTOR_SEARCH=1", async () => {
    const prev = process.env.SENTINAL_DISABLE_VECTOR_SEARCH;
    process.env.SENTINAL_DISABLE_VECTOR_SEARCH = "1";
    let created = false;
    try {
      const out = await runReembedCommand(parseArgs(["reembed"]), {
        store,
        createVectorStore: () => {
          created = true;
          return stub();
        },
        delayMs: 0,
      });
      expect(out).toContain("SENTINAL_DISABLE_VECTOR_SEARCH");
      expect(created).toBe(false);
    } finally {
      if (prev === undefined) delete process.env.SENTINAL_DISABLE_VECTOR_SEARCH;
      else process.env.SENTINAL_DISABLE_VECTOR_SEARCH = prev;
    }
  });

  it("says what to do when vector search is unavailable", async () => {
    const out = await runReembedCommand(parseArgs(["reembed"]), {
      store,
      createVectorStore: () => stub(false),
      delayMs: 0,
    });
    expect(out).toContain("sentinal memory setup");
    expect(out).toContain("PARTIAL");
  });
});

describe("runCli wiring", () => {
  it("help lists `reembed`", async () => {
    const { runCli } = await import("./cli.js");
    const help = await runCli(["help"]);
    expect(help).toContain("reembed");
    expect(help).toContain("--status");
  });
});
