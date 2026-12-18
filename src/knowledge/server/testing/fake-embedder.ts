/**
 * Deterministic test embedder: hashed bag of identifier tokens into 384
 * dimensions, L2-normalized. Texts sharing tokens get similar vectors, so
 * vector search behaves sensibly in tests without a model.
 */
import { identifierTokens, type Embedder } from "../../../retrieval/index.js";

const DIM = 384;

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

export function fakeVector(text: string): Float32Array {
  const v = new Float32Array(DIM);
  const tokens = identifierTokens(text);
  for (const t of tokens.length ? tokens : [text]) v[hash(t) % DIM]! += 1;
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}

export function createFakeEmbedder(): Embedder {
  return {
    id: "fake",
    dim: DIM,
    dtype: "fp32",
    modelKey: "fake|fp32|384",
    async embedQueries(texts) {
      return texts.map(fakeVector);
    },
    async embedDocuments(texts) {
      return texts.map((t) => [fakeVector(t)]);
    },
    async warmup() {
      return { loadMs: 0 };
    },
    async close() {},
  };
}
