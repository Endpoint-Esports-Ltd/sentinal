/**
 * MaxScore pruning of very common query terms in the BM25 keyword list
 * (search-pruning plan, Task 5). Results never change:
 *
 * 1. Exact df per term, with the statement's own filters and match
 *    (`dfSql`, one pass). A term is common when df/N > `PRUNE_DF_RATIO`.
 * 2. The pruned statement (`buildCandidateSql({prune: true})`) matches rows
 *    on the rare terms only; common terms still score every pool row, with
 *    their exact df.
 * 3. A row matching only common terms scores at most
 *    `Σ idf × 2.2 / (1 + 1.2 × 0.25)` in pass 1 (tf = 1, length norm ≥
 *    0.25). If the pruned pool is full and its lowest pass-1 score is
 *    strictly above that bound (+1e-9, the rounding step), no excluded row
 *    could have entered the pool: pool and rescored top `limit` are those of
 *    the full statement. Otherwise the caller re-runs the full keyword half.
 *
 * Only for large projects (`pruneMinRows`): below ~30k rows the rare terms
 * do not fill the 1,000-row pool and the df step is pure cost (Baseline).
 */
import type { CandidateQuery } from "../types.js";
import { FILTER_O } from "./search-filter.js";
import { num, type Tx } from "./tx.js";

/** A term is common above this share of the project's rows. */
export const PRUNE_DF_RATIO = 0.05;
/** Default size from which pruning is tried (rows, `projects.tsv_rows`). */
export const PRUNE_MIN_ROWS = 30_000;
const EPS = 1e-9;

/** Distinct valid terms in first-occurrence order (as the statement's `qt`). */
export function distinctTerms(terms: readonly string[]): string[] {
  return [...new Set(terms.filter((t) => /^[a-z0-9]+$/.test(t)))];
}

/** idf exactly as the SQL computes it. */
export function bm25Idf(n: number, df: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

export function classifyTerms(
  terms: readonly string[],
  dfs: readonly number[],
  n: number,
): { rare: string[]; common: string[] } | null {
  if (terms.length < 2) return null;
  // df > N means drifted statistics (idf < 0): the bound would not hold.
  if (dfs.some((df) => df > n)) return null;
  const rare: string[] = [];
  const common: string[] = [];
  terms.forEach((t, i) =>
    (dfs[i]! / n > PRUNE_DF_RATIO ? common : rare).push(t),
  );
  return rare.length > 0 && common.length > 0 ? { rare, common } : null;
}

/** Highest pass-1 score of a row that matches only the common terms. */
export function pruneBound(commonIdfs: readonly number[]): number {
  return commonIdfs.reduce((s, idf) => s + (idf * 2.2) / 1.3, 0);
}

export function acceptPruned(p: {
  rows: number;
  low: number | null;
  pool: number;
  bound: number;
}): boolean {
  return p.rows >= p.pool && p.low !== null && p.low > p.bound + EPS;
}

/**
 * Exact df of `k` terms ($6…$5+k) under the candidate filters ($1…$4), in
 * ONE pass over the rows matching any term ($5, the OR tsquery — GIN can
 * serve it), each term counted with the statement's own match (simple OR
 * English form). A per-term correlated count re-read the whole project per
 * term (218 ms/term at 100k rows); this pass took 40 ms for three terms.
 */
export function dfSql(k: number): string {
  const idx = Array.from({ length: k }, (_, i) => i);
  return `SELECT ${idx
    .map(
      (i) =>
        `count(*) FILTER (WHERE o.tsv_simple @@ q.s${i} OR o.tsv_en @@ q.e${i}) AS d${i}`,
    )
    .join(",\n         ")}
    FROM (SELECT ${idx
      .map(
        (i) =>
          `to_tsquery('simple', $${6 + i}) AS s${i}, to_tsquery('english', $${6 + i}) AS e${i}`,
      )
      .join(",\n                 ")}) q,
         observations o
   WHERE ${FILTER_O}
     AND (o.tsv_simple @@ to_tsquery('simple', $5) OR o.tsv_en @@ to_tsquery('english', $5))`;
}

export interface PruneSplit {
  /** tsquery of the rare terms (`$11`). */
  rareQuery: string;
  /** Every distinct term with its exact df (`$12`, `$13`). */
  terms: string[];
  dfs: number[];
  /** Highest pass-1 score of a row matching only common terms. */
  bound: number;
  /**
   * N the bound was computed with; the pruned statement scores with it
   * (`$14`) rather than re-reading `projects` in a later READ COMMITTED
   * snapshot, so bound and scores always agree.
   */
  n: number;
}

/**
 * Decide whether to prune this query; runs the df statement when the
 * project is large enough (or `forcePrune`). `null` = run the full statement.
 * `filters` are the candidate statement's $1…$4.
 */
export async function pruneSplit(
  tx: Tx,
  q: Pick<CandidateQuery, "terms" | "forcePrune">,
  filters: readonly unknown[],
  tsvRows: number,
  minRows: number | undefined,
): Promise<PruneSplit | null> {
  if (q.forcePrune === false) return null;
  const min = minRows ?? PRUNE_MIN_ROWS;
  if (!q.forcePrune && (min <= 0 || tsvRows < min)) return null;
  const terms = distinctTerms(q.terms);
  if (terms.length < 2) return null;
  const [row] = (await tx.unsafe(dfSql(terms.length), [
    ...filters,
    terms.join(" | "),
    ...terms,
  ])) as Record<string, unknown>[];
  const dfs = terms.map((_, i) => num(row?.[`d${i}`] ?? 0));
  // N exactly as the statement's `st`: greatest(tsv_rows, 1).
  const n = Math.max(tsvRows, 1);
  const c = classifyTerms(terms, dfs, n);
  if (!c) return null;
  const bound = pruneBound(
    c.common.map((t) => bm25Idf(n, dfs[terms.indexOf(t)]!)),
  );
  return { rareQuery: c.rare.join(" | "), terms, dfs, bound, n };
}
