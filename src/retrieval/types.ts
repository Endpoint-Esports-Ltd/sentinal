/**
 * Retrieval core — shared structural types.
 *
 * `src/retrieval/` is pure TypeScript shared by the local sidecar and the
 * knowledge server. It imports nothing from `src/memory` (stores) and never
 * touches a database; I/O (the transformers module, file reads) is injected.
 * These types are structural so `src/memory` (Observation) and the server's
 * rows both satisfy them without a dependency on this package.
 */

/** Data types the embedder may run a model at. */
export type EmbeddingDtype = "fp32" | "fp16" | "q8" | "int8" | "uint8" | "q4";

/** The subset of an observation the retrieval core reads. */
export interface RetrievalObservation {
  id: number | string;
  type: string;
  title: string;
  content: string;
  filePaths?: string[];
  tags?: string[];
  /** Creation (or last explicit update) time, ms since epoch. */
  timestamp: number;
  /** 0..1, defaults to 1 when absent. */
  qualityScore?: number;
  /** Last time the item was injected/fetched, ms since epoch. */
  lastUsedAt?: number | null;
  useCount?: number;
  /** When set (and ≤ now), the item no longer applies. */
  invalidatedAt?: number | null;
  supersededBy?: number | string | null;
  /** Curated/pinned — always considered for session context. */
  shared?: boolean;
  author?: string | null;
}

export type RetrievalId = RetrievalObservation["id"];

// ─── Transformers v3 (structural, type-only) ─────────────────────────────────

/** Tokenizer surface used for chunking (transformers.js v3 PreTrainedTokenizer). */
export interface TokenizerLike {
  encode(text: string, options?: { add_special_tokens?: boolean }): number[];
  decode(ids: number[], options?: { skip_special_tokens?: boolean }): string;
}

/** Tensor returned by a feature-extraction pipeline. */
export interface FeatureTensor {
  data: Float32Array | ArrayLike<number>;
  dims: number[];
}

/** A loaded `feature-extraction` pipeline. */
export interface FeatureExtractionPipeline {
  (
    texts: string | string[],
    options?: { pooling?: "mean" | "cls" | "none"; normalize?: boolean },
  ): Promise<FeatureTensor>;
  tokenizer: TokenizerLike;
  dispose?: () => Promise<void> | void;
}

export interface PipelineOptions {
  dtype?: EmbeddingDtype;
  device?: string;
  session_options?: {
    intraOpNumThreads?: number;
    interOpNumThreads?: number;
  };
  local_files_only?: boolean;
}

/** Minimal surface of `@huggingface/transformers` v3 that the core uses. */
export interface TransformersV3Module {
  pipeline: (
    task: "feature-extraction",
    model: string,
    options?: PipelineOptions,
  ) => Promise<unknown>;
  env: {
    cacheDir?: string | null;
    allowRemoteModels?: boolean;
    allowLocalModels?: boolean;
    localModelPath?: string;
    useBrowserCache?: boolean;
  };
}

/** Injected module loader; resolves to null when the module is unavailable. */
export type TransformersLoader = () => Promise<TransformersV3Module | null>;
