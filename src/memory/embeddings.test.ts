/**
 * Embedding Service Tests — on the retrieval core (gte-small q8 by default),
 * driven by a fake `@huggingface/transformers` v3 module (no download).
 */

import { describe, it, expect } from "bun:test";
import {
  createFakeTransformers,
  fakeVector,
} from "../retrieval/__fixtures__/fake-transformers.js";
import { DEFAULT_MODEL, vectorModelKey } from "../retrieval/models.js";
import { EmbeddingService, EMBEDDING_CONSTANTS } from "./embeddings.js";
import { SETUP_HINT } from "./native-deps.js";

const fakeService = () => {
  const fake = createFakeTransformers();
  const service = new EmbeddingService({ loader: async () => fake });
  return { fake, service };
};

describe("EmbeddingService (retrieval core)", () => {
  it("defaults to the core's default model", () => {
    expect(EMBEDDING_CONSTANTS.MODEL_NAME).toBe(DEFAULT_MODEL.id);
    expect(EMBEDDING_CONSTANTS.DIMENSIONS).toBe(DEFAULT_MODEL.dim);
    const { service } = fakeService();
    expect(service.modelKey).toBe(
      vectorModelKey(DEFAULT_MODEL, DEFAULT_MODEL.dtype),
    );
    expect(service.dimensions).toBe(384);
  });

  it("initialize loads the model once and warms it up", async () => {
    const { fake, service } = fakeService();
    await Promise.all([service.initialize(), service.initialize()]);
    expect(service.isAvailable()).toBe(true);
    expect(service.getInitError()).toBeNull();
    expect(fake.pipelineCalls.length).toBe(1);
    expect(fake.pipelineCalls[0]!.model).toBe(DEFAULT_MODEL.id);
    expect(fake.inferences.length).toBeGreaterThan(0); // warmup
  });

  it("embed() is a query embedding: one text per inference, 384 dims", async () => {
    const { fake, service } = fakeService();
    await service.initialize();
    const before = fake.inferences.length;
    const v = await service.embed("ledger sync");
    expect(v).toBeInstanceOf(Float32Array);
    expect(v.length).toBe(384);
    expect([...v]).toEqual([...fakeVector("ledger sync", 384)]);
    expect(fake.inferences.slice(before)).toEqual([["ledger sync"]]);
  });

  it("embedBatch() embeds each text", async () => {
    const { service } = fakeService();
    const vs = await service.embedBatch(["a b", "c d"]);
    expect(vs.length).toBe(2);
    expect(await service.embedBatch([])).toEqual([]);
  });

  it("embedDocument() returns 1..4 chunk vectors", async () => {
    const { service } = fakeService();
    const short = await service.embedDocument("short text");
    expect(short.length).toBe(1);
    const long = await service.embedDocument(
      Array.from({ length: 3000 }, (_, i) => `w${i}`).join(" "),
    );
    expect(long.length).toBeGreaterThan(1);
    expect(long.length).toBeLessThanOrEqual(4);
  });

  it("an unavailable v3 module → isAvailable() false with the setup hint", async () => {
    const service = new EmbeddingService({ loader: async () => null });
    await service.initialize();
    expect(service.isAvailable()).toBe(false);
    expect(service.getInitError()).toContain("not available");
    expect(service.getInitError()).toContain(SETUP_HINT);
    await expect(service.embed("x")).rejects.toThrow(/unavailable/);
  });

  it("toBlob / fromBlob round-trip", () => {
    const v = new Float32Array([0.5, -0.25, 1]);
    expect([...EmbeddingService.fromBlob(EmbeddingService.toBlob(v))]).toEqual([
      ...v,
    ]);
  });
});
