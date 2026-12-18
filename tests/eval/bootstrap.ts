/**
 * Paired bootstrap of per-query differences (current − baseline): 1000
 * resamples with a seeded LCG, 95% percentile interval. Deterministic, so a
 * gate verdict never flips between runs on the same numbers.
 */

import type { Interval } from "./types.js";

/** Numerical Recipes 32-bit LCG; returns floats in [0, 1). */
export function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
}

export function pairedBootstrap(
  diffs: readonly number[],
  opts: { resamples?: number; seed?: number; alpha?: number } = {},
): Interval {
  const n = diffs.length;
  if (n === 0) return { mean: 0, lo: 0, hi: 0 };
  const resamples = opts.resamples ?? 1000;
  const alpha = opts.alpha ?? 0.05;
  const rand = lcg(opts.seed ?? 42);
  const mean = diffs.reduce((s, d) => s + d, 0) / n;

  const means: number[] = [];
  for (let r = 0; r < resamples; r++) {
    let s = 0;
    for (let i = 0; i < n; i++) s += diffs[Math.floor(rand() * n)]!;
    means.push(s / n);
  }
  means.sort((a, b) => a - b);
  const at = (q: number) =>
    means[Math.min(resamples - 1, Math.max(0, Math.floor(q * resamples)))]!;
  return { mean, lo: at(alpha / 2), hi: at(1 - alpha / 2) };
}
