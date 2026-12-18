/**
 * Embedding model registry.
 *
 * The default (`Xenova/gte-small`, q8, 384 dims, mean pooling, no prefixes)
 * was chosen by the 2026-12-18 spike on 1,876 real observations: it ties
 * EmbeddingGemma in hybrid search at about 1/10 of the cost (see
 * docs/plans/2026-12-18-distributed-knowledge-server-phase-9.md). Every
 * stored vector records `vectorModelKey(spec, dtype)`, so changing the
 * default later is a background re-embed, never a schema change.
 */

import type { EmbeddingDtype } from "./types.js";

export interface ModelSpec {
  /** Hugging Face model id (transformers.js `pipeline` argument). */
  id: string;
  /** Short key for CLIs and file names. */
  key: string;
  dim: number;
  pooling: "mean" | "cls";
  normalize: true;
  /** Prepended to queries / documents before embedding. */
  queryPrefix: string;
  documentPrefix: string;
  /** Model context length in tokens, special tokens included. */
  maxTokens: number;
  /** Default dtype. Documents and queries always use the same dtype. */
  dtype: EmbeddingDtype;
  supportedDtypes: readonly EmbeddingDtype[];
  /** Only described (existing vectors); not a candidate default. */
  legacy?: boolean;
}

export const DEFAULT_MODEL: ModelSpec = {
  id: "Xenova/gte-small",
  key: "gte-small",
  dim: 384,
  pooling: "mean",
  normalize: true,
  queryPrefix: "",
  documentPrefix: "",
  maxTokens: 512,
  dtype: "q8",
  supportedDtypes: ["q8", "fp32"],
};

/** The model `@xenova/transformers` v2 has embedded with until Phase 10. */
export const LEGACY_MINILM: ModelSpec = {
  id: "Xenova/all-MiniLM-L6-v2",
  key: "minilm",
  dim: 384,
  pooling: "mean",
  normalize: true,
  queryPrefix: "",
  documentPrefix: "",
  maxTokens: 512,
  dtype: "fp32",
  supportedDtypes: ["fp32", "q8"],
  legacy: true,
};

export const MODELS: readonly ModelSpec[] = [DEFAULT_MODEL, LEGACY_MINILM];

/** Look a model up by id or key; throws for unknown models. */
export function getModel(idOrKey: string): ModelSpec {
  const spec = MODELS.find((m) => m.id === idOrKey || m.key === idOrKey);
  if (!spec) {
    throw new Error(
      `Unknown embedding model "${idOrKey}". Supported: ${MODELS.map((m) => m.id).join(", ")}`,
    );
  }
  return spec;
}

/** Return `dtype` when the model supports it, else throw. */
export function assertDtype(
  spec: ModelSpec,
  dtype: EmbeddingDtype,
): EmbeddingDtype {
  if (!spec.supportedDtypes.includes(dtype)) {
    throw new Error(
      `dtype "${dtype}" is not supported for ${spec.id} (supported: ${spec.supportedDtypes.join(", ")})`,
    );
  }
  return dtype;
}

/** Stable `model_id` for vector rows: `<id>|<dtype>|<dim>`. */
export function vectorModelKey(spec: ModelSpec, dtype: EmbeddingDtype): string {
  return `${spec.id}|${dtype}|${spec.dim}`;
}
