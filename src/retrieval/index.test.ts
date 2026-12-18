import { describe, expect, it } from "bun:test";
import * as core from "./index.js";

describe("src/retrieval public API (master contract 'Retrieval core API')", () => {
  it("exports every contract function", () => {
    for (const name of [
      "composeEmbeddingText",
      "createEmbedder",
      "createWorkerEmbedder",
      "identifierTokens",
      "ftsOrQuery",
      "extractEntities",
      "rrf",
      "applyFreshness",
      "mmr",
      "packToBudget",
      "estimateTokens",
      "buildSessionContext",
      "renderContextIndex",
      "normalizePaths",
      "checkCitation",
      "citationHash",
      "supersedes",
      "findSuperseded",
      "getModel",
      "vectorModelKey",
    ]) {
      expect(typeof (core as Record<string, unknown>)[name]).toBe("function");
    }
    expect(core.DEFAULT_MODEL.id).toBe("Xenova/gte-small");
  });
});
