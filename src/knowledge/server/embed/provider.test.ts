import { describe, expect, it } from "bun:test";
import type { TransformersV3Module } from "../../../retrieval/index.js";
import { createServerEmbedder, yieldingTransformers } from "./provider.js";

function fakeModule(log: string[]): TransformersV3Module {
  return {
    env: {},
    async pipeline() {
      const pipe = async (texts: string | string[]) => {
        log.push(`infer:${String(texts)}`);
        return { data: new Float32Array(384).fill(1 / Math.sqrt(384)) };
      };
      return Object.assign(pipe, {
        tokenizer: {
          encode: (t: string) =>
            t
              .split(/\s+/)
              .filter(Boolean)
              .map(() => 1),
          decode: () => "",
        },
        dispose: async () => {
          log.push("dispose");
        },
      });
    },
  };
}

describe("yieldingTransformers", () => {
  it("should yield to the event loop before every inference", async () => {
    const log: string[] = [];
    const mod = yieldingTransformers(fakeModule(log));
    const pipe = (await mod.pipeline("feature-extraction", "m")) as (
      t: string[],
    ) => Promise<unknown>;
    // Unwrapped, the inference would start synchronously inside the call.
    // Wrapped, the caller continues first (the event loop polls I/O there:
    // measured, pending HTTP requests are served between 30 ms chunks).
    const p = pipe(["a"]);
    log.push("caller");
    await p;
    expect(log).toEqual(["caller", "infer:a"]);
  });

  it("should keep tokenizer and dispose, and share env", async () => {
    const log: string[] = [];
    const inner = fakeModule(log);
    const mod = yieldingTransformers(inner);
    mod.env.cacheDir = "/x";
    expect(inner.env.cacheDir).toBe("/x");
    const pipe = (await mod.pipeline("feature-extraction", "m")) as {
      tokenizer: unknown;
      dispose: () => Promise<void>;
    };
    expect(pipe.tokenizer).toBeDefined();
    await pipe.dispose();
    expect(log).toContain("dispose");
  });
});

describe("createServerEmbedder", () => {
  it("should embed through the wrapped module with the configured cache", async () => {
    const log: string[] = [];
    const inner = fakeModule(log);
    const e = createServerEmbedder({
      cacheDir: "/cache",
      offline: true,
      loader: async () => inner,
    });
    const [v] = await e.embedQueries(["hello"]);
    expect(v!.length).toBe(384);
    expect(inner.env.cacheDir).toBe("/cache");
    expect(inner.env.allowRemoteModels).toBe(false);
    await e.close();
  });
});

describe("createServerEmbedder threads", () => {
  async function threadsFor(threads: number | undefined) {
    const seen: unknown[] = [];
    const log: string[] = [];
    const inner = fakeModule(log);
    const e = createServerEmbedder({
      threads,
      loader: async () => ({
        env: inner.env,
        async pipeline(task, model, options) {
          seen.push(options);
          return inner.pipeline(task, model, options);
        },
      }),
    });
    await e.embedQueries(["a"]);
    await e.close();
    return (seen[0] as { session_options: { intraOpNumThreads: number } })
      .session_options.intraOpNumThreads;
  }

  it("should default to one intra-op thread", async () => {
    expect(await threadsFor(undefined)).toBe(1);
  });

  it("should pass EMBED_THREADS through (0 = the runtime default)", async () => {
    expect(await threadsFor(4)).toBe(4);
    expect(await threadsFor(0)).toBe(0);
  });
});
