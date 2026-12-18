/**
 * Embedding Service
 *
 * The sidecar's embedder, on the retrieval core (`src/retrieval/embedder.ts`):
 * `Xenova/gte-small` q8 (384 dims) through `@huggingface/transformers` v3,
 * resolved at runtime by `resolveTransformersV3` (bare import from source,
 * or the bundle `sentinal memory setup` provisions for compiled binaries).
 *
 * Queries are embedded one text per inference (q8 vectors are
 * batch-dependent); documents are chunked to ≤ 4 token windows.
 *
 * Gracefully degrades: if the model can't load, `isAvailable()` returns false
 * (with an error naming `sentinal memory setup`, which the sidecar's
 * self-heal keys on) and callers fall back to FTS-only search.
 */

import { join } from "node:path";
import { createEmbedder, type Embedder } from "../retrieval/embedder.js";
import type { TransformersLoader } from "../retrieval/types.js";
import { DEFAULT_MODEL, type ModelSpec } from "../retrieval/models.js";
import { getSentinalHome } from "./db-path.js";
import { resolveTransformersV3, SETUP_HINT } from "./native-deps.js";

// ─── Constants ────────────────────────────────────────────────────────────────

export const EMBEDDING_CONSTANTS = {
  MODEL_NAME: DEFAULT_MODEL.id,
  DIMENSIONS: DEFAULT_MODEL.dim,
  MAX_TOKENS: DEFAULT_MODEL.maxTokens,
  /** Legacy (v1 per-field vectors): text was truncated to this many chars. */
  MAX_TEXT_LENGTH: 2000,
} as const;

/**
 * Transformers.js model cache directory
 * (`$SENTINAL_HOME/models`, D2 seam — defaults to `~/.sentinal/models`).
 * Read fresh on every call so tests can redirect via SENTINAL_HOME.
 */
export function getModelsCacheDir(): string {
  return join(getSentinalHome(), "models");
}

export interface EmbeddingServiceOptions {
  /** Resolves the transformers v3 module. Default `resolveTransformersV3`. */
  loader?: TransformersLoader;
  /** Model spec or id/key. Default: the core's default (gte-small). */
  model?: ModelSpec | string;
  /** Model download cache. Default `getModelsCacheDir()`. */
  cacheDir?: string;
}

// ─── Service ──────────────────────────────────────────────────────────────────

export class EmbeddingService {
  private readonly embedder: Embedder;
  private initPromise: Promise<void> | null = null;
  private available = false;
  private initError: string | null = null;

  constructor(opts: EmbeddingServiceOptions = {}) {
    const loaderErrors: string[] = [];
    this.embedder = createEmbedder({
      model: opts.model,
      loader:
        opts.loader ?? (() => resolveTransformersV3({ errors: loaderErrors })),
      loaderErrors,
      cacheDir: opts.cacheDir ?? getModelsCacheDir(),
      allowRemoteModels: true,
    });
  }

  /** `<model id>|<dtype>|<dim>` — stored with every vector. */
  get modelKey(): string {
    return this.embedder.modelKey;
  }

  get dimensions(): number {
    return this.embedder.dim;
  }

  /**
   * Load the model and run one inference. Concurrent calls share one load;
   * a failure is recorded (`isAvailable()` false) and not retried.
   */
  async initialize(): Promise<void> {
    this.initPromise ??= this.doInitialize();
    return this.initPromise;
  }

  private async doInitialize(): Promise<void> {
    try {
      await this.embedder.warmup();
      this.available = true;
    } catch (error) {
      this.available = false;
      const message = error instanceof Error ? error.message : String(error);
      this.initError = message.includes(SETUP_HINT)
        ? message
        : `${message} (${SETUP_HINT})`;
    }
  }

  /** Whether the embedding model is loaded and ready */
  isAvailable(): boolean {
    return this.available;
  }

  /** Error message if initialization failed */
  getInitError(): string | null {
    return this.initError;
  }

  private async ready(): Promise<void> {
    await this.initialize();
    if (!this.available) {
      throw new Error(
        `Embedding service unavailable: ${this.initError ?? "unknown error"}`,
      );
    }
  }

  /** Query embedding for one text (cached by the core's LRU). */
  async embed(text: string): Promise<Float32Array> {
    await this.ready();
    return (await this.embedder.embedQueries([text]))[0]!;
  }

  /** Query embeddings, one inference per text. */
  async embedBatch(texts: string[]): Promise<Float32Array[]> {
    if (texts.length === 0) return [];
    await this.ready();
    return this.embedder.embedQueries(texts);
  }

  /** Document embedding: 1..4 chunk vectors. */
  async embedDocument(text: string): Promise<Float32Array[]> {
    await this.ready();
    return (await this.embedder.embedDocuments([text]))[0]!;
  }

  /** Release the model (a later call loads it again). */
  async close(): Promise<void> {
    await this.embedder.close();
  }

  /**
   * Convert a Float32Array embedding to a Uint8Array blob for sqlite-vec storage.
   */
  static toBlob(embedding: Float32Array): Uint8Array {
    return new Uint8Array(
      embedding.buffer,
      embedding.byteOffset,
      embedding.byteLength,
    );
  }

  /**
   * Convert a Uint8Array blob from sqlite-vec back to Float32Array.
   */
  static fromBlob(blob: Uint8Array): Float32Array {
    return new Float32Array(
      blob.buffer.slice(blob.byteOffset, blob.byteOffset + blob.byteLength),
    );
  }
}
