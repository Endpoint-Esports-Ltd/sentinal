import { describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import type { EvalObservation } from "../types.js";
import {
  coverageFromEnv,
  createLocalSidecarAdapter,
  shiftToNow,
} from "./local-sidecar.js";

const DAY = 86_400_000;
const obs = (
  id: number | string,
  title: string,
  content: string,
  timestamp: number,
): EvalObservation => ({
  id,
  type: "decision",
  title,
  content,
  filePaths: [`svc/${id}.ts`],
  tags: [],
  timestamp,
});

const corpus = [
  obs(
    "a",
    "Ledger sync uses cursors",
    "reconcileLedgerBatch walks a cursor",
    10 * DAY,
  ),
  obs("b", "Invoice batching", "Invoices are grouped per tenant", 20 * DAY),
  obs("c", "Thumbnail sizes", "Three thumbnail sizes on upload", 30 * DAY),
];

describe("shiftToNow", () => {
  it("moves the newest observation to now − 1 day and keeps relative ages", () => {
    const now = 1_000 * DAY;
    const shifted = shiftToNow(corpus, now);
    expect(Math.max(...shifted.map((o) => o.timestamp))).toBe(now - DAY);
    expect(shifted[1]!.timestamp - shifted[0]!.timestamp).toBe(10 * DAY);
  });
});

describe("local-sidecar adapter (real src/memory pipeline, FTS only)", () => {
  it("indexes through MemoryStore and maps ids back to corpus ids", async () => {
    const a = createLocalSidecarAdapter({ vectors: false });
    await a.index(corpus);
    expect(await a.search("how does the ledger sync work", 10)).toEqual(["a"]);
    expect((await a.search("reconcileLedgerBatch failure", 10))[0]).toBe("a");
    expect(await a.search("the and of", 10)).toEqual([]);
    await a.close?.();
  });

  it("removes its temporary SENTINAL data on close", async () => {
    const a = createLocalSidecarAdapter({ vectors: false });
    await a.index(corpus);
    const dir = (a as { tempDir?: () => string }).tempDir?.();
    expect(dir && existsSync(dir)).toBe(true);
    await a.close?.();
    expect(existsSync(dir!)).toBe(false);
  });
});

describe("local-sidecar session context (Phase 10: the real restore lists)", () => {
  it("uses buildRestoreLists: time travel to `now`, entity hits on changed files", async () => {
    const a = createLocalSidecarAdapter({ vectors: false });
    await a.index(corpus);
    const r = await a.sessionContext!(
      {
        sid: "s1",
        now: 25 * DAY, // c (30d) is in the future
        context: { branch: "feat/invoices", changedFiles: ["svc/a.ts"] },
        rel: {},
      },
      1000,
      { diversify: false },
    );
    expect(r.ids).toContain("a"); // entity hit on svc/a.ts
    expect(r.ids).toContain("b");
    expect(r.ids).not.toContain("c");
    expect(r.tokens).toBeGreaterThan(0);
    await a.close?.();
  });

  it("is the restore path, not the generic eval helper", async () => {
    const src = await Bun.file(
      new URL("./local-sidecar.ts", import.meta.url),
    ).text();
    expect(src).toContain("buildRestoreLists");
  });
});

describe("partial vector coverage (Deviation 1: search during the re-embed)", () => {
  it("embeds only the newest fraction, like the real re-embed", async () => {
    const { bowEmbeddingService } =
      await import("../../../src/memory/__fixtures__/bow-transformers.js");
    const four = [
      ...corpus,
      obs("d", "Queue retries", "retry backoff", 40 * DAY),
    ];
    const a = createLocalSidecarAdapter({
      createEmbeddings: bowEmbeddingService,
      coverage: 0.5,
    });
    await a.index(four);
    expect([...a.embedded()].sort()).toEqual(["c", "d"]);
    expect(await a.search("ledger cursor", 10)).toContain("a"); // keyword still finds it
    await a.close?.();
  });

  it("reads SENTINAL_EVAL_COVERAGE (clamped to 0..1; invalid → full)", () => {
    expect(coverageFromEnv("0.5")).toBe(0.5);
    expect(coverageFromEnv("2")).toBe(1);
    expect(coverageFromEnv("-1")).toBe(0);
    expect(coverageFromEnv(undefined)).toBe(1);
    expect(coverageFromEnv("abc")).toBe(1);
  });
});
