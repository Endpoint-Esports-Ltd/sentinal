/**
 * Maximal Marginal Relevance — diversity for session-context packing only.
 *
 * The 2026-12-18 spike showed MMR never improves search relevance
 * (−.005 to −.02 nDCG), so search does not use it. Session context may, behind
 * a `diversify` flag that the eval harness's session-start set decides.
 * Relevance is min-max normalized over the candidates (spike method).
 */

export interface MmrCandidate<Id> {
  id: Id;
  score: number;
  /** L2-normalized vector; candidates without one have no redundancy term. */
  vector?: Float32Array;
}

export interface MmrOptions {
  /** Relevance weight; 1 = pure relevance. Default 0.7. */
  lambda?: number;
  /** Number to select. Default all. */
  k?: number;
}

function dot(a: Float32Array, b: Float32Array): number {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i]! * b[i]!;
  return s;
}

/** Greedy MMR selection over candidates (in any order). */
export function mmr<Id, C extends MmrCandidate<Id>>(
  candidates: readonly C[],
  opts: MmrOptions = {},
): C[] {
  const lambda = opts.lambda ?? 0.7;
  const k = Math.min(opts.k ?? candidates.length, candidates.length);
  if (k <= 0) return [];
  const scores = candidates.map((c) => c.score);
  const max = Math.max(...scores);
  const min = Math.min(...scores);
  const rel = (c: C) => (max === min ? 1 : (c.score - min) / (max - min));

  const pool = [...candidates].sort((a, b) => b.score - a.score);
  const selected: C[] = [];
  while (selected.length < k && pool.length > 0) {
    let best = -Infinity;
    let bestIdx = 0;
    pool.forEach((c, i) => {
      let redundancy = 0;
      if (c.vector) {
        for (const s of selected) {
          if (s.vector) {
            redundancy = Math.max(redundancy, dot(c.vector, s.vector));
          }
        }
      }
      const value = lambda * rel(c) - (1 - lambda) * redundancy;
      if (value > best) {
        best = value;
        bestIdx = i;
      }
    });
    selected.push(pool.splice(bestIdx, 1)[0]!);
  }
  return selected;
}
