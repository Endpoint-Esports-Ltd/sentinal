/**
 * A fake `@huggingface/transformers` v3 module for unit tests — no model
 * download. Tokens are whitespace-separated words; an embedding is a
 * deterministic, L2-normalized function of the text.
 */

import type {
  FeatureTensor,
  PipelineOptions,
  TransformersV3Module,
} from "../types.js";

export interface FakeCall {
  task: string;
  model: string;
  options?: PipelineOptions;
}

export interface FakeModule extends TransformersV3Module {
  pipelineCalls: FakeCall[];
  /** Every input batch the pipeline was called with. */
  inferences: string[][];
}

export function fakeVector(text: string, dim: number): Float32Array {
  const v = new Float32Array(dim);
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  }
  for (let i = 0; i < dim; i++) {
    h = Math.imul(h ^ i, 16777619);
    v[i] = ((h >>> 0) % 1000) / 1000 - 0.5;
  }
  const n = Math.hypot(...v) || 1;
  for (let i = 0; i < dim; i++) v[i]! /= n;
  return v;
}

export function createFakeTransformers(
  opts: { dim?: number } = {},
): FakeModule {
  const dim = opts.dim ?? 384;
  const mod: FakeModule = {
    pipelineCalls: [],
    inferences: [],
    env: {},
    async pipeline(task, model, options) {
      mod.pipelineCalls.push({ task, model, options });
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
        batch.forEach((t, i) => data.set(fakeVector(t, dim), i * dim));
        return { data, dims: [batch.length, dim] };
      };
      pipe.tokenizer = {
        encode: (text: string) => text.split(/\s+/).filter(Boolean).map(idOf),
        decode: (ids: number[]) => ids.map((i) => vocab[i]).join(" "),
      };
      pipe.dispose = async () => {};
      return pipe;
    },
  };
  return mod;
}
