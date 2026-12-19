/**
 * Eval runner and regression gate.
 *
 * `runEval` indexes a corpus into an adapter, scores every query and (when
 * the adapter supports it) the session-start cases with diversify off and
 * on. `compareToBaseline` pairs per-query nDCG@10 by qid and fails a
 * category only when its mean drops by more than `maxDrop` AND the paired
 * bootstrap's upper bound is below zero (a significant drop).
 *
 * Privacy: results and baselines hold ids, sets and numbers — never query
 * or observation text — and baselines may only be written for corpora under
 * tests/eval/fixtures/ (`assertBaselineCorpus`).
 */

import { resolve, sep } from "node:path";
import { pairedBootstrap } from "./bootstrap.js";
import { queryMetrics, sessionRecall, summarize } from "./metrics.js";
import type {
  Baseline,
  EvalCorpus,
  EvalResult,
  QueryResult,
  RetrievalAdapter,
  SetSummary,
} from "./types.js";

export const DEFAULT_K = 10;
/** ≈ 15–20 index lines: small enough that ranking matters. */
export const DEFAULT_SESSION_BUDGET = 500;
export const DEFAULT_MAX_DROP = 0.03;

export interface RunEvalOptions {
  corpus: EvalCorpus;
  adapter: RetrievalAdapter;
  k?: number;
  sessionBudget?: number;
}

export async function runEval(opts: RunEvalOptions): Promise<EvalResult> {
  const { corpus, adapter } = opts;
  const k = opts.k ?? DEFAULT_K;
  await adapter.index(corpus.observations);

  const perQuery: QueryResult[] = [];
  for (const q of corpus.queries) {
    const ranked = await adapter.search(q.query, k);
    perQuery.push({ qid: q.qid, set: q.set, ...queryMetrics(ranked, q.rel) });
  }

  const result: EvalResult = {
    adapter: adapter.name,
    corpus: corpus.name,
    corpusVersion: corpus.version,
    perQuery,
    summary: summarize(perQuery),
  };

  const sessions = corpus.sessions ?? [];
  if (adapter.sessionContext && sessions.length > 0) {
    const budget = opts.sessionBudget ?? DEFAULT_SESSION_BUDGET;
    const plain: { recall: number; tokens: number }[] = [];
    const div: { recall: number; tokens: number }[] = [];
    for (const c of sessions) {
      for (const [diversify, sink] of [
        [false, plain],
        [true, div],
      ] as const) {
        const r = await adapter.sessionContext(c, budget, { diversify });
        sink.push({ recall: sessionRecall(r.ids, c.rel), tokens: r.tokens });
      }
    }
    const avg = (xs: { recall: number; tokens: number }[]) => ({
      recall: xs.reduce((s, x) => s + x.recall, 0) / xs.length,
      tokens: xs.reduce((s, x) => s + x.tokens, 0) / xs.length,
    });
    result.sessions = {
      budget,
      plain: avg(plain),
      diversified: avg(div),
      diversifyDelta: pairedBootstrap(
        div.map((d, i) => d.recall - plain[i]!.recall),
      ),
    };
  }

  await adapter.close?.();
  return result;
}

/** The committed form of a result: ids, sets and per-query numbers only. */
export function baselineFromResult(r: EvalResult): Baseline {
  return {
    corpus: r.corpus,
    corpusVersion: r.corpusVersion,
    adapter: r.adapter,
    perQuery: r.perQuery.map(({ qid, set, r5, r10, mrr, ndcg }) => ({
      qid,
      set,
      r5,
      r10,
      mrr,
      ndcg,
    })),
    summary: r.summary,
  };
}

export interface CategoryComparison {
  base: number;
  cur: number;
  /** cur − base, mean nDCG@10 over paired queries. */
  d: number;
  lo: number;
  hi: number;
  n: number;
  regressed: boolean;
}

export interface Comparison {
  pass: boolean;
  maxDrop: number;
  categories: Record<string, CategoryComparison>;
  /** qids in the result with no baseline entry (not gated). */
  unpaired: string[];
  /** Baseline qids absent from the result — a silently dropped query fails the gate. */
  missing: string[];
}

interface Pair {
  set: string;
  cur: number;
  base: number;
}

/** Per-category means, deltas and bootstrap CIs of paired nDCG@10. */
function categoriesOf(
  pairs: Pair[],
  regressed: (d: number, hi: number) => boolean,
): Record<string, CategoryComparison> {
  const categories: Record<string, CategoryComparison> = {};
  const groups: [string, Pair[]][] = [
    ...(["A", "B", "C", "D"] as const).map(
      (s) => [s, pairs.filter((p) => p.set === s)] as [string, Pair[]],
    ),
    ["all", pairs.filter((p) => p.set !== "D")],
  ];
  for (const [name, ps] of groups) {
    if (ps.length === 0) continue;
    const mean = (f: (p: Pair) => number) =>
      ps.reduce((s, p) => s + f(p), 0) / ps.length;
    const ci = pairedBootstrap(ps.map((p) => p.cur - p.base));
    const d = mean((p) => p.cur) - mean((p) => p.base);
    categories[name] = {
      base: mean((p) => p.base),
      cur: mean((p) => p.cur),
      d,
      lo: ci.lo,
      hi: ci.hi,
      n: ps.length,
      regressed: regressed(d, ci.hi),
    };
  }
  return categories;
}

function pair(
  cur: EvalResult,
  base: Baseline,
): { pairs: Pair[]; unpaired: string[]; missing: string[] } {
  const baseBy = new Map(base.perQuery.map((q) => [q.qid, q]));
  const pairs = cur.perQuery
    .filter((q) => baseBy.has(q.qid))
    .map((q) => ({ set: q.set, cur: q.ndcg, base: baseBy.get(q.qid)!.ndcg }));
  const unpaired = cur.perQuery
    .filter((q) => !baseBy.has(q.qid))
    .map((q) => q.qid);
  const curIds = new Set(cur.perQuery.map((q) => q.qid));
  const missing = base.perQuery
    .filter((q) => !curIds.has(q.qid))
    .map((q) => q.qid);
  return { pairs, unpaired, missing };
}

export function compareToBaseline(
  cur: EvalResult,
  base: Baseline,
  opts: { maxDrop?: number } = {},
): Comparison {
  const maxDrop = opts.maxDrop ?? DEFAULT_MAX_DROP;
  const { pairs, unpaired, missing } = pair(cur, base);
  const categories = categoriesOf(pairs, (d, hi) => d < -maxDrop && hi < 0);
  return {
    pass:
      missing.length === 0 &&
      Object.values(categories).every((c) => !c.regressed),
    maxDrop,
    categories,
    unpaired,
    missing,
  };
}

/**
 * `--against`: the most a category's mean nDCG@10 may trail the reference
 * adapter. A point-estimate rule with no CI escape hatch — "must not lose to
 * keyword-only on any category" (Phase 10 carry-over), with noise tolerance.
 */
export const AGAINST_TOLERANCE = 0.01;

export interface AdapterComparison {
  pass: boolean;
  tolerance: number;
  categories: Record<string, CategoryComparison>;
  missing: string[];
}

/** Compare two adapters' results on the same corpus, per category. */
export function compareAdapters(
  cur: EvalResult,
  ref: EvalResult,
  opts: { tolerance?: number } = {},
): AdapterComparison {
  const tolerance = opts.tolerance ?? AGAINST_TOLERANCE;
  const { pairs, missing } = pair(cur, baselineFromResult(ref));
  const categories = categoriesOf(pairs, (d) => d < -tolerance);
  return {
    pass:
      missing.length === 0 &&
      Object.values(categories).every((c) => !c.regressed),
    tolerance,
    categories,
    missing,
  };
}

/** Throws unless `corpusPath` lies under tests/eval/fixtures/. */
export function assertBaselineCorpus(corpusPath: string): void {
  const fixtures = resolve(import.meta.dir, "fixtures") + sep;
  if (!resolve(corpusPath).startsWith(fixtures)) {
    throw new Error(
      `Refusing to write a baseline for ${corpusPath}: baselines are committed, so only corpora under tests/eval/fixtures/ may have one.`,
    );
  }
}

export function formatSummary(summary: Record<string, SetSummary>): string {
  const rows = Object.entries(summary).map(
    ([set, s]) =>
      `${set.padEnd(4)} n=${String(s.n).padStart(4)}  R@5 ${s.r5.toFixed(3)}  R@10 ${s.r10.toFixed(3)}  MRR ${s.mrr.toFixed(3)}  nDCG@10 ${s.ndcg.toFixed(3)}`,
  );
  return rows.join("\n");
}
