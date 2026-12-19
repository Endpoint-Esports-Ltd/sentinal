/**
 * Fusion search (Phase 10 Task 7): vector + keyword (v2 FTS) + entity lists,
 * weighted RRF (`fusionWeights`), core freshness, validity filtering.
 * Real sqlite-vec (test preload) + a bag-of-words fake embedder.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { rrf } from "../../retrieval/rrf.js";
import { bowEmbeddingService } from "../__fixtures__/bow-transformers.js";
import { MemoryStore } from "../store.js";
import type { CreateObservation, Observation } from "../types.js";
import { VectorStore, loadCustomSqlite } from "../vector-store.js";
import {
  fusionCandidates,
  fusionSearch,
  queryEntities,
} from "./fusion-search.js";
import { SearchOrchestrator } from "./orchestrator.js";

loadCustomSqlite();

const DAY = 86_400_000;
const NOW = Date.now();
let store: MemoryStore;
let vectors: VectorStore;
let available = false;

beforeEach(async () => {
  store = new MemoryStore(":memory:");
  vectors = new VectorStore(store.getRawDb(), bowEmbeddingService());
  await vectors.initialize();
  available = vectors.isAvailable();
});
afterEach(() => store.close());

async function add(o: Partial<CreateObservation>): Promise<Observation> {
  const obs = store.insertObservation({
    sessionId: "s",
    projectPath: "/p/a",
    timestamp: NOW - DAY,
    type: "decision",
    title: "t",
    content: "c",
    filePaths: [],
    tags: [],
    metadata: {},
    ...o,
  });
  if (available) await vectors.indexObservation(obs);
  return obs;
}

const filters = (f: Record<string, unknown> = {}) =>
  ({
    limit: 10,
    offset: 0,
    orderBy: "relevance",
    exactMatch: false,
    ...f,
  }) as never;

describe("queryEntities", () => {
  it("collects filter files and path-like tokens of the query", () => {
    expect(
      queryEntities("why does svc/ledger/sync.ts call reconcile", ["a/b.ts"]),
    ).toEqual(["a/b.ts", "svc/ledger/sync.ts"]);
    expect(queryEntities("plain words only", undefined)).toEqual([]);
  });
});

describe("fusionSearch", () => {
  it("fuses the three lists with fusionWeights and applies core freshness", async () => {
    if (!available) return;
    const a = await add({
      title: "Ledger cursor sync",
      content: "cursor walk",
    });
    const b = await add({
      title: "Invoice batching",
      content: "group by tenant",
    });
    const lists = await fusionCandidates(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters(),
    );
    expect(lists.vector[0]).toBe(a.id);
    expect(lists.keyword).toEqual([a.id]);
    expect(lists.entity).toEqual([]);

    const r = await fusionSearch(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters(),
      NOW,
    );
    expect(r[0]!.observation.id).toBe(a.id);
    const base = rrf([lists.vector, lists.keyword, lists.entity], {
      weights: [1, 1, 1],
    }).find((f) => f.id === a.id)!.score;
    // multiplicative freshness: a 1-day-old, quality-1 row scores > base
    expect(r[0]!.score).toBeGreaterThan(base);
    expect(r[0]!.score).toBeLessThan(base * 1.2);
    void b;
  });

  it("the entity list boosts a row about a changed file", async () => {
    if (!available) return;
    const plain = await add({
      title: "Ledger cursor notes",
      content: "cursor",
    });
    const onFile = await add({
      title: "Ledger notes",
      content: "unrelated words entirely",
      filePaths: ["svc/ledger/sync.ts"],
    });
    const without = await fusionSearch(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters(),
      NOW,
    );
    expect(without[0]!.observation.id).toBe(plain.id);
    const withFiles = await fusionSearch(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters({ files: ["svc/ledger/sync.ts"] }),
      NOW,
    );
    const ids = withFiles.map((x) => x.observation.id);
    expect(ids.indexOf(onFile.id)).toBeLessThan(
      without.map((x) => x.observation.id).indexOf(onFile.id),
    );
  });

  it("hides invalidated and superseded rows unless includeInvalid", async () => {
    if (!available) return;
    const old = await add({ title: "Ledger cursor sync", content: "cursor" });
    const gone = await add({
      title: "Ledger cursor retired",
      content: "cursor",
    });
    const live = await add({ title: "Ledger cursor live", content: "cursor" });
    store
      .getRawDb()
      .prepare("UPDATE observations SET superseded_by = ? WHERE id = ?")
      .run(live.id, old.id);
    store.invalidate(gone.id, NOW - 1000);
    const deps = { store, vectorStore: vectors };
    const visible = (
      await fusionSearch(deps, "ledger cursor", filters(), NOW)
    ).map((x) => x.observation.id);
    expect(visible).toEqual([live.id]);
    const all = (
      await fusionSearch(
        deps,
        "ledger cursor",
        filters({ includeInvalid: true }),
        NOW,
      )
    ).map((x) => x.observation.id);
    expect(all.sort()).toEqual([old.id, gone.id, live.id].sort());
  });

  it("an invalidation in the future does not hide the row yet", async () => {
    if (!available) return;
    const o = await add({ title: "Ledger cursor", content: "cursor" });
    store.invalidate(o.id, NOW + DAY);
    const r = await fusionSearch(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters(),
      NOW,
    );
    expect(r.map((x) => x.observation.id)).toEqual([o.id]);
  });

  it("respects project, type and offset", async () => {
    if (!available) return;
    const a = await add({ title: "Ledger cursor a", content: "cursor" });
    await add({
      title: "Ledger cursor b",
      content: "cursor",
      projectPath: "/p/b",
    });
    await add({ title: "Ledger cursor c", content: "cursor", type: "pattern" });
    const r = await fusionSearch(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters({ project: "/p/a", type: "decision" }),
      NOW,
    );
    expect(r.map((x) => x.observation.id)).toEqual([a.id]);
    const page2 = await fusionSearch(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters({ offset: 1 }),
      NOW,
    );
    expect(page2.length).toBe(2);
  });

  it("the orchestrator's hybrid path is the fusion search", async () => {
    if (!available) return;
    const a = await add({
      title: "Ledger cursor sync",
      content: "cursor walk",
    });
    const o = new SearchOrchestrator(store, vectors);
    expect(o.getStrategyName("ledger")).toBe("hybrid");
    const r = await o.search("ledger cursor");
    expect(r[0]!.id).toBe(a.id);
  });
});

describe("keyword list (v2 FTS) without vectors", () => {
  it("finds camelCase parts and hides invalid rows in FTS-only search too", async () => {
    const a = await add({
      title: "Batch",
      content: "reconcileLedgerBatch runs nightly",
    });
    const b = await add({
      title: "Batch 2",
      content: "reconcileLedgerBatch again",
    });
    store.invalidate(b.id, NOW - 1);
    const o = new SearchOrchestrator(store, null);
    const r = await o.search("ledger");
    expect(r.map((x) => x.id)).toEqual([a.id]);
    const inc = await o.search("ledger", { includeInvalid: true });
    expect(inc.map((x) => x.id).sort()).toEqual([a.id, b.id].sort());
  });
});

describe("candidate cap", () => {
  it("never asks the vector store for more than MAX_CANDIDATES, whatever the offset", async () => {
    const { MAX_CANDIDATES } = await import("./fusion-search.js");
    const store = new MemoryStore(":memory:");
    const asked: number[] = [];
    const vs = {
      isAvailable: () => true,
      search: async (_q: string, o: { limit: number }) => {
        asked.push(o.limit);
        return [];
      },
    } as unknown as VectorStore;
    await fusionCandidates({ store, vectorStore: vs }, "ledger", {
      limit: 20,
      offset: 50_000,
      orderBy: "relevance",
      exactMatch: false,
    });
    expect(asked).toEqual([MAX_CANDIDATES]);
    store.close();
  });
});
