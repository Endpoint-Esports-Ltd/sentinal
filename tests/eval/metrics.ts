/**
 * Retrieval metrics (spike method): Recall@k = hits / min(|rel|, k),
 * MRR@10, nDCG@10 with gain 2^g − 1. "all" = sets A+B+C; D is reported
 * separately because its queries share no words with their targets.
 */

import type {
  Metrics,
  ObservationId,
  QueryResult,
  SetSummary,
} from "./types.js";

const K = 10;

function dedupe(ids: readonly ObservationId[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    const s = String(id);
    if (!seen.has(s)) {
      seen.add(s);
      out.push(s);
    }
  }
  return out;
}

export function queryMetrics(
  ranked: readonly ObservationId[],
  rel: Record<string, number>,
): Metrics {
  const top = dedupe(ranked).slice(0, K);
  const relevant = Object.entries(rel).filter(([, g]) => g > 0);
  const nRel = relevant.length;
  if (nRel === 0) return { r5: 0, r10: 0, mrr: 0, ndcg: 0 };
  const grade = (id: string) => rel[id] ?? 0;

  const recallAt = (k: number) =>
    top.slice(0, k).filter((id) => grade(id) > 0).length / Math.min(nRel, k);

  const first = top.findIndex((id) => grade(id) > 0);
  const mrr = first < 0 ? 0 : 1 / (first + 1);

  let dcg = 0;
  top.forEach((id, i) => {
    dcg += (2 ** grade(id) - 1) / Math.log2(i + 2);
  });
  let idcg = 0;
  relevant
    .map(([, g]) => g)
    .sort((a, b) => b - a)
    .slice(0, K)
    .forEach((g, i) => {
      idcg += (2 ** g - 1) / Math.log2(i + 2);
    });

  return {
    r5: recallAt(5),
    r10: recallAt(10),
    mrr,
    ndcg: idcg > 0 ? dcg / idcg : 0,
  };
}

function mean(rows: readonly Metrics[]): SetSummary {
  const n = rows.length;
  const avg = (f: (m: Metrics) => number) =>
    n ? rows.reduce((s, r) => s + f(r), 0) / n : 0;
  return {
    n,
    r5: avg((r) => r.r5),
    r10: avg((r) => r.r10),
    mrr: avg((r) => r.mrr),
    ndcg: avg((r) => r.ndcg),
  };
}

/** Per-set means plus "all" (A+B+C). Sets with no queries are omitted. */
export function summarize(
  rows: readonly QueryResult[],
): Record<string, SetSummary> {
  const out: Record<string, SetSummary> = {};
  for (const set of ["A", "B", "C", "D"] as const) {
    const r = rows.filter((x) => x.set === set);
    if (r.length) out[set] = mean(r);
  }
  const all = rows.filter((x) => x.set !== "D");
  if (all.length) out.all = mean(all);
  return out;
}

/** Share of relevant ids present in the packed session context. */
export function sessionRecall(
  packed: readonly ObservationId[],
  rel: Record<string, number>,
): number {
  const relevant = Object.keys(rel).filter((id) => (rel[id] ?? 0) > 0);
  if (relevant.length === 0) return 0;
  const have = new Set(packed.map(String));
  return relevant.filter((id) => have.has(id)).length / relevant.length;
}
