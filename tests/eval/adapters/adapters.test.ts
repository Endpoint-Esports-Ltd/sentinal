import { describe, expect, it } from "bun:test";
import { createFakeTransformers } from "../../../src/retrieval/__fixtures__/fake-transformers.js";
import { runEval } from "../runner.js";
import type { EvalCorpus, EvalObservation } from "../types.js";
import { createFtsAdapter } from "./fts-identsplit.js";
import { createHybridAdapter } from "./hybrid-gte.js";
import { contextQuery } from "./session.js";

const DAY = 86_400_000;
const obs = (
  id: number,
  title: string,
  content: string,
  filePaths: string[] = [],
  timestamp = id * DAY,
): EvalObservation => ({
  id,
  type: "decision",
  title,
  content,
  filePaths,
  tags: [],
  timestamp,
});

const corpus: EvalCorpus = {
  name: "tiny",
  version: 1,
  observations: [
    obs(
      1,
      "Ledger sync uses cursors",
      "reconcileLedgerBatch walks the ledger_sync_cursor",
      ["svc/ledger/sync.ts"],
    ),
    obs(
      2,
      "Invoice batching",
      "Invoices are grouped per tenant before rendering",
      ["svc/billing/runner.ts"],
    ),
    obs(3, "Thumbnail sizes", "Three thumbnail sizes are rendered on upload", [
      "media/thumbs.ts",
    ]),
    obs(
      4,
      "Unrelated note",
      "Moved configuration into an environment variable",
    ),
  ],
  queries: [
    { qid: "B1", set: "B", query: "reconcileLedgerBatch bug", rel: { "1": 1 } },
    { qid: "B2", set: "B", query: "ledger sync cursor", rel: { "1": 1 } },
    {
      qid: "A1",
      set: "A",
      query: "group invoices per tenant",
      rel: { "2": 2 },
    },
    { qid: "C1", set: "C", query: "thumbnail upload failed", rel: { "3": 2 } },
  ],
  sessions: [
    {
      sid: "S1",
      now: 10 * DAY,
      context: {
        branch: "feat/ledger-sync",
        changedFiles: ["svc/ledger/sync.ts"],
        lastPrompt: "continue the ledger work",
      },
      rel: { "1": 1 },
    },
  ],
};

describe("contextQuery", () => {
  it("joins branch words, plan, task, prompt and changed files", () => {
    expect(
      contextQuery({
        branch: "feat/ledger-sync",
        plan: "docs/plans/x.md",
        task: "Task",
        changedFiles: ["a/b.ts"],
        lastPrompt: "go",
      }),
    ).toBe("feat ledger sync docs/plans/x.md Task go a/b.ts");
  });
});

describe("fts-identsplit adapter", () => {
  it("finds identifiers through the split column and ranks by bm25", async () => {
    const a = createFtsAdapter();
    await a.index(corpus.observations);
    expect((await a.search("reconcileLedgerBatch bug", 10))[0]).toBe(1);
    // camelCase parts match plain words
    expect((await a.search("ledger batch", 10))[0]).toBe(1);
    expect((await a.search("group invoices per tenant", 10))[0]).toBe(2);
    expect(await a.search("the and of", 10)).toEqual([]);
    await a.close?.();
  });

  it("runs end to end, with session context that includes changed-file hits", async () => {
    const r = await runEval({ corpus, adapter: createFtsAdapter() });
    expect(r.summary.B!.r10).toBe(1);
    expect(r.sessions!.plain.recall).toBe(1);
    expect(r.sessions!.plain.tokens).toBeGreaterThan(0);
  });

  it("session context never includes observations from after 'now'", async () => {
    const a = createFtsAdapter();
    await a.index([
      ...corpus.observations,
      obs(
        9,
        "Ledger future",
        "ledger sync later",
        ["svc/ledger/sync.ts"],
        99 * DAY,
      ),
    ]);
    const r = await a.sessionContext!(corpus.sessions![0]!, 2000, {
      diversify: false,
    });
    expect(r.ids).not.toContain(9);
  });
});

describe("hybrid-gte adapter (fake model)", () => {
  it("fuses vector and keyword rankings and supports diversify", async () => {
    const fake = createFakeTransformers();
    const a = createHybridAdapter({ loader: async () => fake });
    const r = await runEval({ corpus, adapter: a });
    expect(r.adapter).toBe("hybrid-gte");
    expect(r.summary.B!.r10).toBe(1);
    expect(r.sessions!.diversified.recall).toBe(1);
    // one inference per document chunk plus one per distinct query
    expect(fake.inferences.length).toBeGreaterThanOrEqual(
      corpus.observations.length,
    );
  });
});
