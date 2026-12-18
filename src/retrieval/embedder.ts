/**
 * The shared embedder (D4) — one model, configuration and dtype for the
 * local sidecar and the knowledge server.
 *
 * - The `@huggingface/transformers` v3 module is INJECTED (`loader`): the
 *   sidecar and server pass `resolveTransformersV3` from
 *   src/memory/native-deps.ts, tests pass a fake. This file never imports
 *   transformers, so `src/retrieval` stays pure.
 * - One text per inference call: q8 uses dynamic activation quantization, so
 *   a text embedded inside a padded batch gets a slightly different vector
 *   (spike: min cosine 0.998) — and batching bought nothing on CPU. One text
 *   per call keeps vectors deterministic across sidecar and server.
 * - Queries are cached (LRU, `model|dtype|normalized text`); long documents
 *   are chunked to the model's context (≤ `maxChunks`), so `embedDocuments`
 *   returns the chunk vectors of each document.
 */

import { chunkByTokens } from "./chunk.js";
import type { ModelSpec } from "./models.js";
import {
  DEFAULT_MODEL,
  assertDtype,
  getModel,
  vectorModelKey,
} from "./models.js";
import { LruCache, queryCacheKey } from "./query-cache.js";
import type {
  EmbeddingDtype,
  FeatureExtractionPipeline,
  TransformersLoader,
} from "./types.js";

export interface EmbedderOptions {
  /** Model spec or id/key. Default: the registry default (gte-small). */
  model?: ModelSpec | string;
  /** Default: the model's dtype. */
  dtype?: EmbeddingDtype;
  /** Resolves the transformers v3 module (null = unavailable). */
  loader: TransformersLoader;
  /**
   * Where the loader records why it failed (e.g. the `errors` array given to
   * resolveTransformersV3); quoted in EmbedderUnavailableError.
   */
  loaderErrors?: readonly string[];
  /** Download cache for models. */
  cacheDir?: string;
  /** Baked/offline model directory (server image). */
  localModelPath?: string;
  /** Allow downloads from the Hugging Face Hub. Default true. */
  allowRemoteModels?: boolean;
  /** onnxruntime intra-op threads. Default 1. */
  intraOpNumThreads?: number;
  /** Query LRU entries. Default 1000; 0 disables. */
  queryCacheSize?: number;
  /** Chunks per document. Default 4. */
  maxChunks?: number;
}

export interface Embedder {
  readonly id: string;
  readonly dim: number;
  readonly dtype: EmbeddingDtype;
  /** `<id>|<dtype>|<dim>` — the `model_id` stored with every vector. */
  readonly modelKey: string;
  embedQueries(texts: readonly string[]): Promise<Float32Array[]>;
  /** Chunk vectors per document (1..maxChunks each). */
  embedDocuments(texts: readonly string[]): Promise<Float32Array[][]>;
  /** Load the model and run one inference (readiness checks). */
  warmup(): Promise<{ loadMs: number }>;
  /** Dispose the model; a later call loads it again. */
  close(): Promise<void>;
}

export class EmbedderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmbedderUnavailableError";
  }
}

/** Special tokens a BERT-style model adds ([CLS], [SEP]). */
const SPECIAL_TOKENS = 2;
const WARMUP_TEXT = "warmup";

export function createEmbedder(opts: EmbedderOptions): Embedder {
  const spec =
    typeof opts.model === "string"
      ? getModel(opts.model)
      : (opts.model ?? DEFAULT_MODEL);
  const dtype = assertDtype(spec, opts.dtype ?? spec.dtype);
  const cache = new LruCache<Float32Array>(opts.queryCacheSize ?? 1000);
  const maxChunks = opts.maxChunks ?? 4;
  let loading: Promise<FeatureExtractionPipeline> | null = null;

  async function load(): Promise<FeatureExtractionPipeline> {
    const unavailable = (reasons: readonly string[]) =>
      new EmbedderUnavailableError(
        [
          "@huggingface/transformers is not available. Run: sentinal memory setup",
          ...reasons.map((r) => `  - ${r}`),
        ].join("\n"),
      );
    let mod;
    try {
      mod = await opts.loader();
    } catch (e) {
      throw unavailable([
        ...(opts.loaderErrors ?? []),
        e instanceof Error ? e.message : String(e),
      ]);
    }
    if (!mod) throw unavailable(opts.loaderErrors ?? []);
    if (opts.cacheDir !== undefined) mod.env.cacheDir = opts.cacheDir;
    if (opts.localModelPath !== undefined) {
      mod.env.localModelPath = opts.localModelPath;
    }
    if (opts.allowRemoteModels !== undefined) {
      mod.env.allowRemoteModels = opts.allowRemoteModels;
    }
    mod.env.useBrowserCache = false;
    return (await mod.pipeline("feature-extraction", spec.id, {
      dtype,
      session_options: {
        intraOpNumThreads: opts.intraOpNumThreads ?? 1,
        interOpNumThreads: 1,
      },
    })) as FeatureExtractionPipeline;
  }

  function pipeline(): Promise<FeatureExtractionPipeline> {
    if (!loading) {
      loading = load();
      // A failed load is not cached: the next call retries.
      loading.catch(() => {
        loading = null;
      });
    }
    return loading;
  }

  async function embedOne(
    pipe: FeatureExtractionPipeline,
    text: string,
  ): Promise<Float32Array> {
    const out = await pipe([text], { pooling: spec.pooling, normalize: true });
    const data = Float32Array.from(out.data);
    if (data.length !== spec.dim) {
      throw new Error(
        `Embedding dimension mismatch for ${spec.id}: expected ${spec.dim}, got ${data.length}`,
      );
    }
    return data;
  }

  return {
    id: spec.id,
    dim: spec.dim,
    dtype,
    modelKey: vectorModelKey(spec, dtype),

    async embedQueries(texts) {
      if (texts.length === 0) return [];
      const out: Float32Array[] = [];
      for (const text of texts) {
        const key = queryCacheKey(spec.id, dtype, text);
        let v = cache.get(key);
        if (!v) {
          v = await embedOne(await pipeline(), spec.queryPrefix + text);
          cache.set(key, v);
        }
        out.push(v);
      }
      return out;
    },

    async embedDocuments(texts) {
      if (texts.length === 0) return [];
      const pipe = await pipeline();
      const prefixTokens = spec.documentPrefix
        ? pipe.tokenizer.encode(spec.documentPrefix, {
            add_special_tokens: false,
          }).length
        : 0;
      const window = spec.maxTokens - SPECIAL_TOKENS - prefixTokens;
      const out: Float32Array[][] = [];
      for (const text of texts) {
        const chunks = chunkByTokens(text, pipe.tokenizer, {
          maxTokens: window,
          maxChunks,
        });
        const vectors: Float32Array[] = [];
        for (const chunk of chunks) {
          vectors.push(await embedOne(pipe, spec.documentPrefix + chunk));
        }
        out.push(vectors);
      }
      return out;
    },

    async warmup() {
      const t0 = performance.now();
      const pipe = await pipeline();
      await embedOne(pipe, spec.queryPrefix + WARMUP_TEXT);
      return { loadMs: Math.round(performance.now() - t0) };
    },

    async close() {
      const current = loading;
      loading = null;
      cache.clear();
      if (!current) return;
      try {
        await (await current).dispose?.();
      } catch {
        /* a failed load has nothing to dispose */
      }
    },
  };
}
