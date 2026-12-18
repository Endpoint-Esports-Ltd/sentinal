/**
 * HybridStrategy is the Phase 10 fusion search (see ../fusion-search.ts).
 */

import { describe, it, expect } from "bun:test";
import { bowEmbeddingService } from "../../__fixtures__/bow-transformers.js";
import { MemoryStore } from "../../store.js";
import { VectorStore, loadCustomSqlite } from "../../vector-store.js";
import { fusionSearch } from "../fusion-search.js";
import { HybridStrategy } from "./hybrid.js";

loadCustomSqlite();

describe("HybridStrategy", () => {
  it("returns the fusion search's ranking", async () => {
    const store = new MemoryStore(":memory:");
    const vectors = new VectorStore(store.getRawDb(), bowEmbeddingService());
    await vectors.initialize();
    if (!vectors.isAvailable()) return;
    for (const [title, content] of [
      ["Ledger cursor sync", "cursor walk"],
      ["Invoice batching", "group by tenant"],
      ["Ledger notes", "keyset pagination"],
    ]) {
      const o = store.insertObservation({
        sessionId: "s",
        projectPath: "/p",
        timestamp: Date.now() - 1000,
        type: "decision",
        title: title!,
        content: content!,
        filePaths: [],
        tags: [],
        metadata: {},
      });
      await vectors.indexObservation(o);
    }
    const filters = {
      limit: 10,
      offset: 0,
      orderBy: "relevance" as const,
      exactMatch: false,
    };
    const got = await new HybridStrategy(store, vectors).search(
      "ledger cursor",
      filters,
    );
    const want = await fusionSearch(
      { store, vectorStore: vectors },
      "ledger cursor",
      filters,
    );
    expect(got.map((g) => g.observation.id)).toEqual(
      want.map((w) => w.observation.id),
    );
    store.close();
  });
});
