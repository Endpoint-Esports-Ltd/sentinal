import { afterEach, describe, expect, it } from "bun:test";
import { pathToFileURL } from "node:url";
import { join } from "node:path";
import { createWorkerEmbedder } from "./worker-embedder.js";
import type { Embedder } from "./embedder.js";
import { fakeVector } from "./__fixtures__/fake-transformers.js";

const fixture = (name: string) =>
  pathToFileURL(join(import.meta.dir, "__fixtures__", name)).href;

describe("createWorkerEmbedder", () => {
  let e: Embedder | null = null;
  afterEach(async () => {
    await e?.close();
    e = null;
  });

  it("embeds queries and documents in a Worker with the injected loader module", async () => {
    e = createWorkerEmbedder({
      loaderModule: fixture("fake-transformers-loader.ts"),
    });
    expect(e.id).toBe("Xenova/gte-small");
    expect(e.dim).toBe(384);
    const [q] = await e.embedQueries(["hello"]);
    expect(q).toBeInstanceOf(Float32Array);
    expect(Array.from(q!)).toEqual(Array.from(fakeVector("hello", 384)));
    const docs = await e.embedDocuments(["a doc", "another"]);
    expect(docs).toHaveLength(2);
    expect(docs[0]![0]!.length).toBe(384);
  }, 20_000);

  it("caches queries on the main thread", async () => {
    e = createWorkerEmbedder({
      loaderModule: fixture("fake-transformers-loader.ts"),
    });
    const [a] = await e.embedQueries(["same"]);
    const [b] = await e.embedQueries([" same "]);
    expect(b).toBe(a!);
  }, 20_000);

  it("warms up and reports load time", async () => {
    e = createWorkerEmbedder({
      loaderModule: fixture("fake-transformers-loader.ts"),
    });
    const r = await e.warmup();
    expect(r.loadMs).toBeGreaterThanOrEqual(0);
  }, 20_000);

  it("propagates loader failures as errors", async () => {
    e = createWorkerEmbedder({
      loaderModule: fixture("null-transformers-loader.ts"),
    });
    await expect(e.embedQueries(["x"])).rejects.toThrow(/not available/);
  }, 20_000);

  it("rejects pending and later calls after close()", async () => {
    e = createWorkerEmbedder({
      loaderModule: fixture("fake-transformers-loader.ts"),
    });
    await e.warmup();
    await e.close();
    await expect(e.embedQueries(["late"])).rejects.toThrow(/closed/);
    e = null;
  }, 20_000);
});
