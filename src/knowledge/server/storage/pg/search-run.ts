/**
 * Runs a hybrid search's two halves — the vector top-K and the BM25 keyword
 * top-K (with MaxScore pruning) — in two `withScope` transactions AT ONCE,
 * one pool connection each (10k-latency plan: the halves used to run back to
 * back in one statement, 54 ms p50 at 10k rows against a 30 ms target).
 *
 * Each half reads the one `projects` column it needs (vector: `row_count`
 * for routing; keyword: `tsv_rows` for pruning) and sets its own
 * transaction-local settings. The two snapshots may differ: a write
 * committed between them can appear in one list only (HA.md). Both halves
 * are settled before the search answers or throws, so no transaction
 * outlives it.
 */
import type { SQL } from "bun";
import type { CandidateLists, CandidateQuery, ProjectScope } from "../types.js";
import { acceptPruned, pruneSplit } from "./search-prune.js";
import {
  BM25_POOL_FACTOR,
  buildCandidateSql,
  candidateParams,
  ftsList,
  ftsQuery,
  searchSettings,
  vectorHalf,
  type SearchRow,
  type SearchSqlOptions,
  type VectorMode,
} from "./search-sql.js";
import { num, pgArray, withScope } from "./tx.js";

type VectorPart = Pick<CandidateLists, "vector" | "vectorFallback"> & {
  plan: VectorMode;
};
type KeywordPart = Pick<CandidateLists, "fts" | "prune">;

function vectorPart(
  sql: SQL,
  ps: ProjectScope,
  q: CandidateQuery,
  opts: SearchSqlOptions,
): Promise<VectorPart> {
  return withScope(sql, ps, async (tx) => {
    const [p] =
      await tx`SELECT row_count FROM projects WHERE project_id = ${ps.projectId}`;
    const vector: VectorMode =
      q.forcePlan ??
      (num(p?.row_count ?? 0) > opts.exactMaxRows ? "hnsw" : "exact");
    await opts.halfBarrier?.("vector");
    await searchSettings(tx, vector, opts);
    const rows = (await tx.unsafe(
      buildCandidateSql({ vector, fts: false }),
      candidateParams(sql, ps, q, vector),
    )) as SearchRow[];
    return {
      ...(await vectorHalf(tx, sql, ps, q, vector, rows)),
      plan: vector,
    };
  });
}

function keywordPart(
  sql: SQL,
  ps: ProjectScope,
  q: CandidateQuery,
  opts: SearchSqlOptions,
): Promise<KeywordPart> {
  return withScope(sql, ps, async (tx) => {
    const [p] =
      await tx`SELECT tsv_rows FROM projects WHERE project_id = ${ps.projectId}`;
    await opts.halfBarrier?.("keyword");
    await searchSettings(tx, "none", opts);
    const params = candidateParams(sql, ps, q, "none");
    const full = async () =>
      ftsList(
        (await tx.unsafe(
          buildCandidateSql({ vector: "none", fts: true }),
          params,
        )) as SearchRow[],
      );
    const split = await pruneSplit(
      tx,
      q,
      params.slice(0, 4),
      num(p?.tsv_rows ?? 0),
      opts.pruneMinRows,
    );
    if (!split) return { fts: await full() };
    const rows = (await tx.unsafe(
      buildCandidateSql({ vector: "none", fts: true, prune: true }),
      [
        ...params,
        split.rareQuery,
        pgArray(sql, split.terms, "TEXT"),
        pgArray(sql, split.dfs, "BIGINT"),
        split.n,
      ],
    )) as SearchRow[];
    const head = rows.find((r) => r.pool_rows != null);
    const accepted = acceptPruned({
      rows: num(head?.pool_rows ?? 0),
      low: head?.pool_low == null ? null : Number(head.pool_low),
      pool: q.limit * BM25_POOL_FACTOR,
      bound: split.bound,
    });
    return accepted
      ? { fts: ftsList(rows), prune: "hit" }
      : { fts: await full(), prune: "fallback" };
  });
}

export async function searchCandidates(
  sql: SQL,
  ps: ProjectScope,
  q: CandidateQuery,
  opts: SearchSqlOptions,
): Promise<CandidateLists> {
  const [v, k] = await Promise.allSettled([
    q.queryVector ? vectorPart(sql, ps, q, opts) : null,
    ftsQuery(q.terms) !== "" ? keywordPart(sql, ps, q, opts) : null,
  ]);
  if (v.status === "rejected") throw v.reason;
  if (k.status === "rejected") throw k.reason;
  return {
    vector: v.value?.vector ?? [],
    fts: k.value?.fts ?? [],
    plan: v.value?.plan ?? "none",
    ...(k.value?.prune ? { prune: k.value.prune } : {}),
    ...(v.value?.vectorFallback ? { vectorFallback: true as const } : {}),
  };
}
