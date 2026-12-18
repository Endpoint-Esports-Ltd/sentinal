import { describe, expect, it } from "bun:test";
import { createEmbedder, EmbedderUnavailableError } from "./embedder.js";
import type { ModelSpec } from "./models.js";
import { DEFAULT_MODEL } from "./models.js";
import { createFakeTransformers } from "./__fixtures__/fake-transformers.js";

const prefixed: ModelSpec = {
  ...DEFAULT_MODEL,
  id: "test/prefixed",
  key: "prefixed",
  queryPrefix: "query: ",
  documentPrefix: "passage: ",
  maxTokens: 12,
};

describe("createEmbedder", () => {
  it("exposes the default model's id, dim and dtype without loading", () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({ loader: async () => fake });
    expect(e.id).toBe("Xenova/gte-small");
    expect(e.dim).toBe(384);
    expect(e.dtype).toBe("q8");
    expect(e.modelKey).toBe("Xenova/gte-small|q8|384");
    expect(fake.pipelineCalls).toHaveLength(0);
  });

  it("configures env and passes dtype + thread options to pipeline() once", async () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({
      loader: async () => fake,
      cacheDir: "/tmp/models",
      allowRemoteModels: false,
      localModelPath: "/opt/models",
      intraOpNumThreads: 2,
    });
    await Promise.all([e.embedQueries(["a"]), e.embedQueries(["b"])]);
    expect(fake.pipelineCalls).toHaveLength(1);
    expect(fake.pipelineCalls[0]).toEqual({
      task: "feature-extraction",
      model: "Xenova/gte-small",
      options: {
        dtype: "q8",
        session_options: { intraOpNumThreads: 2, interOpNumThreads: 1 },
      },
    });
    expect(fake.env.cacheDir).toBe("/tmp/models");
    expect(fake.env.allowRemoteModels).toBe(false);
    expect(fake.env.localModelPath).toBe("/opt/models");
  });

  it("applies query/document prefixes and runs ONE text per inference", async () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({ model: prefixed, loader: async () => fake });
    await e.embedQueries(["x", "y"]);
    await e.embedDocuments(["d1"]);
    expect(fake.inferences).toEqual([
      ["query: x"],
      ["query: y"],
      ["passage: d1"],
    ]);
  });

  it("returns L2-normalized vectors of the model dim", async () => {
    const e = createEmbedder({ loader: async () => createFakeTransformers() });
    const [v] = await e.embedQueries(["hello"]);
    expect(v).toBeInstanceOf(Float32Array);
    expect(v!.length).toBe(384);
    expect(Math.hypot(...v!)).toBeCloseTo(1, 5);
  });

  it("caches query embeddings by model|dtype|normalized text", async () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({ loader: async () => fake });
    const [a] = await e.embedQueries(["  same   query "]);
    const [b] = await e.embedQueries(["same query"]);
    expect(fake.inferences).toHaveLength(1);
    expect(b).toEqual(a!);
    // documents are never cached
    await e.embedDocuments(["same query"]);
    await e.embedDocuments(["same query"]);
    expect(fake.inferences).toHaveLength(3);
  });

  it("chunks long documents (≤ maxChunks) and keeps short ones whole", async () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({
      model: prefixed,
      loader: async () => fake,
      maxChunks: 3,
    });
    const long = Array.from({ length: 100 }, (_, i) => `t${i}`).join(" ");
    const [chunks, short] = await e.embedDocuments([long, "short doc"]);
    // window = maxTokens(12) - 2 special - 1 prefix token = 9
    expect(chunks).toHaveLength(3);
    expect(short).toHaveLength(1);
    expect(fake.inferences[0]![0]).toBe(
      "passage: " + Array.from({ length: 9 }, (_, i) => `t${i}`).join(" "),
    );
  });

  it("throws EmbedderUnavailableError when the loader yields null, and retries later", async () => {
    let calls = 0;
    const fake = createFakeTransformers();
    const e = createEmbedder({
      loader: async () => (++calls === 1 ? null : fake),
    });
    await expect(e.embedQueries(["x"])).rejects.toBeInstanceOf(
      EmbedderUnavailableError,
    );
    expect((await e.embedQueries(["x"]))[0]!.length).toBe(384);
  });

  it("unavailable errors carry the loader's reasons", async () => {
    const errors: string[] = [];
    const e = createEmbedder({
      loader: async () => {
        errors.push("bundle: not found");
        return null;
      },
      loaderErrors: errors,
    });
    await expect(e.embedQueries(["x"])).rejects.toThrow(/bundle: not found/);
    const t = createEmbedder({
      loader: async () => {
        throw new Error("dlopen failed");
      },
    });
    const err = await t.embedQueries(["x"]).catch((x: unknown) => x);
    expect(err).toBeInstanceOf(EmbedderUnavailableError);
    expect((err as Error).message).toContain("dlopen failed");
  });

  it("throws when the model's output dim does not match the spec", async () => {
    const e = createEmbedder({
      loader: async () => createFakeTransformers({ dim: 128 }),
    });
    await expect(e.embedQueries(["x"])).rejects.toThrow(/dimension/);
  });

  it("rejects a dtype the model does not support", () => {
    expect(() =>
      createEmbedder({ loader: async () => null, dtype: "q4" }),
    ).toThrow(/not supported/);
  });

  it("warmup loads the model and embeds once, bypassing the cache", async () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({ loader: async () => fake });
    const r = await e.warmup();
    expect(r.loadMs).toBeGreaterThanOrEqual(0);
    expect(fake.inferences).toHaveLength(1);
    await e.embedQueries(["warmup"]);
    expect(fake.inferences).toHaveLength(2);
  });

  it("close() disposes the pipeline and a later call reloads", async () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({ loader: async () => fake });
    await e.embedQueries(["a"]);
    await e.close();
    await e.embedQueries(["b"]);
    expect(fake.pipelineCalls).toHaveLength(2);
  });

  it("handles empty input without loading", async () => {
    const fake = createFakeTransformers();
    const e = createEmbedder({ loader: async () => fake });
    expect(await e.embedQueries([])).toEqual([]);
    expect(await e.embedDocuments([])).toEqual([]);
    expect(fake.pipelineCalls).toHaveLength(0);
  });
});
