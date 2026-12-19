/**
 * Reciprocal Rank Fusion.
 *
 * Fuses ranked lists whose scores are not comparable (vector cosine vs BM25)
 * by rank only: `score(id) = Σ weight_i / (k + rank_i)`, rank 1-based. The
 * 2026-12-18 spike chose k = 60 and equal weights (a 0.5 keyword weight did
 * not help), replacing the 0.7/0.3 mix of raw scores.
 */

export interface RrfOptions {
  /** Rank offset. Default 60. */
  k?: number;
  /** Per-list weights (default 1 each). */
  weights?: readonly number[];
}

export interface Fused<Id> {
  id: Id;
  score: number;
}

/** Fuse ranked id lists; ties keep first-appearance order. */
export function rrf<Id>(
  lists: readonly (readonly Id[])[],
  opts: RrfOptions = {},
): Fused<Id>[] {
  const k = opts.k ?? 60;
  const scores = new Map<Id, number>();
  lists.forEach((list, li) => {
    const w = opts.weights?.[li] ?? 1;
    const seen = new Set<Id>();
    list.forEach((id, rank) => {
      if (seen.has(id)) return;
      seen.add(id);
      scores.set(id, (scores.get(id) ?? 0) + w / (k + rank + 1));
    });
  });
  // Map iteration order is insertion order, and sort is stable.
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score);
}
