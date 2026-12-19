/**
 * A bag-of-words fake `@huggingface/transformers` v3 module for memory tests:
 * texts that share words get similar vectors (cosine ≈ word overlap), so KNN
 * ranking is meaningful without a model download. Words are lowercased
 * `[a-z0-9]+` runs, each hashed into one of `dim` buckets.
 */

import type {
  FeatureTensor,
  TransformersV3Module,
} from "../../retrieval/types.js";
import { EmbeddingService } from "../embeddings.js";

const words = (text: string): string[] =>
  text.toLowerCase().match(/[a-z0-9]+/g) ?? [];

function bucket(word: string, dim: number): number {
  let h = 2166136261;
  for (let i = 0; i < word.length; i++) {
    h = Math.imul(h ^ word.charCodeAt(i), 16777619);
  }
  return (h >>> 0) % dim;
}

export function bowVector(text: string, dim = 384): Float32Array {
  const v = new Float32Array(dim);
  for (const w of words(text)) v[bucket(w, dim)]! += 1;
  const n = Math.hypot(...v);
  if (n === 0) {
    v[0] = 1;
    return v;
  }
  for (let i = 0; i < dim; i++) v[i]! /= n;
  return v;
}

export interface BowModule extends TransformersV3Module {
  inferences: string[][];
}

export function createBowTransformers(dim = 384): BowModule {
  const mod: BowModule = {
    inferences: [],
    env: {},
    async pipeline() {
      const vocab: string[] = [];
      const idOf = (w: string) => {
        const i = vocab.indexOf(w);
        if (i >= 0) return i;
        vocab.push(w);
        return vocab.length - 1;
      };
      const pipe = async (texts: string | string[]): Promise<FeatureTensor> => {
        const batch = Array.isArray(texts) ? texts : [texts];
        mod.inferences.push(batch);
        const data = new Float32Array(batch.length * dim);
        batch.forEach((t, i) => data.set(bowVector(t, dim), i * dim));
        return { data, dims: [batch.length, dim] };
      };
      pipe.tokenizer = {
        encode: (text: string) => text.split(/\s+/).filter(Boolean).map(idOf),
        decode: (ids: number[]) => ids.map((i) => vocab[i]).join(" "),
      };
      return pipe;
    },
  };
  return mod;
}

/** An `EmbeddingService` over the bag-of-words fake. */
export function bowEmbeddingService(): EmbeddingService {
  const mod = createBowTransformers();
  return new EmbeddingService({ loader: async () => mod });
}
