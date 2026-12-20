/**
 * Hybrid search candidates in ONE SQL statement: a vector top-K and a
 * full-text top-K over the same filtered base set, returned with their ranks
 * so `search/pipeline.ts` can fuse them with the shared `rrf()`.
 *
 * Size routing (master plan, "Server performance"): projects up to
 * `exactMaxRows` rows scan their chunk vectors exactly through the
 * `(tenant, project, model)` B-tree — the `+ 0` makes the ORDER BY
 * expression unindexable, so HNSW is never used. Larger projects use HNSW
 * with `hnsw.iterative_scan = relaxed_order` and `ef_search`, taking more
 * chunk rows than needed and max-pooling them per observation. Each branch
 * filters `observations` itself and carries only ids until the final
 * select, which fetches the ≤ 2 × limit winners.
 */
import type { SQL } from "bun";
import type {
  Candidate,
  CandidateLists,
  CandidateQuery,
  ProjectScope,
} from "../types.js";
import { FILTER_O } from "./search-filter.js";
import { acceptPruned, pruneSplit } from "./search-prune.js";
import { CAND_COLS, toCandidate, type CandRow } from "./rows.js";
import { num, pgArray, vectorLiteral, withScope, type Tx } from "./tx.js";

export interface SearchSqlOptions {
  exactMaxRows: number;
  efSearch: number;
  /**
   * `work_mem` (MB) for the search transaction only; 0/absent = the server
   * default. 8 MB keeps the BM25 pass-1 sort in memory at 100k rows (the
   * 4 MB default spilled 4.4 MB to disk). Measured gain is within noise
   * (search-pruning plan, Baseline); larger values make the planner pick a
   * hash aggregate that spills again.
   */
  workMemMb?: number;
  /**
   * Projects with at least this many rows try MaxScore pruning of common
   * terms (`search-prune.ts`); 0 = never. Default `PRUNE_MIN_ROWS`.
   */
  pruneMinRows?: number;
  /**
   * `hnsw.max_scan_tuples` for the iterative scan; absent = pgvector's
   * default (20 000). Mainly a test seam for the exact fallback.
   */
  maxScanTuples?: number;
}

/** Chunk rows fetched from HNSW before grouping by observation. */
export const HNSW_CHUNK_FACTOR = 4;

/**
 * BM25 pass-1 pool: `limit` × this rows are rescored with exact tf. 20 gave
 * keyword lists identical to the single-pass statement on every synthetic
 * and private eval query (10 changed 3 of 216 private ones).
 */
export const BM25_POOL_FACTOR = 20;

export function buildCandidateSql(o: {
  vector: "none" | "exact" | "hnsw";
  fts: boolean;
  /**
   * MaxScore-pruned keyword half (`search-prune.ts`): `hit` matches the rare
   * terms ($11) only, df comes from the exact counts ($12 terms, $13 df),
   * and each row carries the pool's size and lowest pass-1 score.
   */
  prune?: boolean;
}): string {
  const pr = o.prune === true;
  // Exact: every chunk of the project (B-tree on (tenant, project, model);
  // the `+ 0` keeps HNSW out). HNSW: the top $10 chunks of rows that PASS
  // the filters — the filters sit inside the ordered LIMIT, so the
  // iterative scan (`relaxed_order`) keeps pulling chunks until $10 pass.
  // Filtering after the LIMIT returned short lists, even none, when the
  // nearest chunks belonged to rejected rows (validity is always applied).
  // Both carry only (id, created_at) until the final select.
  const vec =
    o.vector === "none"
      ? `SELECT NULL::bigint AS id, NULL::float8 AS d
           WHERE false AND $5::text IS NULL AND $6::text IS NULL AND $10::bigint IS NULL`
      : o.vector === "exact"
        ? `SELECT o.id, min((v.embedding <=> $5::halfvec) + 0) AS d
             FROM observation_vectors v JOIN observations o ON o.id = v.observation_id
            WHERE v.project_id = $1 AND v.model_id = $6 AND ${FILTER_O}
              AND $10::bigint > 0
            GROUP BY o.id, o.created_at ORDER BY d, o.created_at, o.id LIMIT $8`
        : `SELECT c.id, min(c.d) AS d
             FROM (SELECT o.id, o.created_at, v.embedding <=> $5::halfvec AS d
                     FROM observation_vectors v
                     JOIN observations o ON o.id = v.observation_id
                    WHERE v.project_id = $1 AND v.model_id = $6 AND ${FILTER_O}
                    ORDER BY d LIMIT $10) c
            GROUP BY c.id, c.created_at ORDER BY d, c.created_at, c.id LIMIT $8`;
  // BM25 (Phase 4 Task 8: `ts_rank` has no
  // IDF, so a row matching several common words outranked the one holding a
  // rare identifier — private corpus set B .58 vs local FTS5 bm25 .75).
  // Per query term: df over the visible rows, idf = ln(1 + (N − df + .5)/
  // (df + .5)); the length norm uses distinct lexemes (k1 = 1.2, b = .75).
  // N and avgdl are the project's stored statistics over ALL its rows
  // (`projects.tsv_rows` / `tsv_len_sum`, kept by the V3 triggers): a
  // per-query count of the visible rows scanned the whole project.
  // A term matches its simple or English form. Two passes (Task 15 load):
  // pass 1 scores every match with tf = 1 and keeps the top limit × BM25_POOL_FACTOR;
  // pass 2 rescores that pool with the real tf (positions in tsv_simple),
  // which only the pool pays for. tf saturates (k1), so a row outside the
  // pool would need a large tf to reach the top `limit`.
  // `OFFSET 0` keeps the tf lateral from being inlined: inlined, its
  // subquery ran once per reference (twice per pool row and term).
  // Scores are rounded to 1e-9: term contributions are summed in array
  // order, so twins would otherwise differ in the last bits and lose the
  // tie rule. Equal scores oldest first (freshness re-ranks by age later); the vector
  // list breaks distance ties the same way.
  const fts = o.fts
    ? `WITH qt AS (
         SELECT t, to_tsquery('simple', t) AS qs, to_tsquery('english', t) AS qe
           FROM (SELECT DISTINCT t FROM unnest(string_to_array($7, ' | ')) t
                  WHERE t <> '') x
       ),
       hit AS (
         SELECT o.id, o.created_at, o.tsv_simple, o.tsv_en FROM observations o
          WHERE ${FILTER_O}
            AND (o.tsv_simple @@ to_tsquery('simple', ${pr ? "$11" : "$7"})
                 OR o.tsv_en @@ to_tsquery('english', ${pr ? "$11" : "$7"}))
       ),
       m AS (
         SELECT h.id, h.created_at, qt.t, length(h.tsv_simple)::float8 AS len
           FROM hit h JOIN qt ON h.tsv_simple @@ qt.qs OR h.tsv_en @@ qt.qe
       ),
       st AS (
         SELECT ${pr ? "$14::float8" : "greatest(p.tsv_rows, 1)::float8"} AS n,
                greatest(p.tsv_len_sum::float8 / greatest(p.tsv_rows, 1), 1) AS avgdl
           FROM projects p WHERE p.project_id = $1
       ),
       w AS (
         SELECT m.id, m.created_at, m.t,
                ln(1 + (st.n - df.df + 0.5) / (df.df + 0.5)) AS idf,
                1.2 * (0.25 + 0.75 * m.len / st.avgdl) AS kn
           FROM m JOIN ${
             pr
               ? "(SELECT t, df::float8 AS df FROM unnest($12::text[], $13::bigint[]) AS d(t, df))"
               : "(SELECT t, count(*)::float8 AS df FROM m GROUP BY t)"
           } df
             ON df.t = m.t
          CROSS JOIN st
       ),
       pool AS (
         SELECT id, created_at, array_agg(t) AS ts, array_agg(idf) AS idfs,
                max(kn) AS kn${pr ? ", sum(idf * 2.2 / (1 + kn)) AS s1" : ""}
           FROM w GROUP BY id, created_at
          ORDER BY sum(idf * 2.2 / (1 + kn)) DESC, created_at ASC, id ASC
          LIMIT $8 * ${BM25_POOL_FACTOR}
       )
       SELECT p.id,
              round(sum(x.idf * tf.tf * 2.2 / (tf.tf + p.kn))::numeric, 9)::float8 AS r${
                pr
                  ? `,
              (SELECT count(*) FROM pool)::int AS pool_rows,
              (SELECT min(s1) FROM pool)::float8 AS pool_low`
                  : ""
              }
         FROM pool p
         JOIN observations o ON o.id = p.id
        CROSS JOIN LATERAL unnest(p.ts, p.idfs) AS x(t, idf)
        CROSS JOIN LATERAL (
          SELECT coalesce((SELECT array_length(u.positions, 1)
                             FROM unnest(o.tsv_simple) u WHERE u.lexeme = x.t), 1)::float8 AS tf
          OFFSET 0
        ) tf
        GROUP BY p.id, p.created_at
        ORDER BY r DESC, p.created_at ASC, p.id ASC LIMIT $8`
    : `SELECT NULL::bigint AS id, NULL::float8 AS r WHERE false AND $7::text IS NULL`;
  return `WITH vec AS (${vec}),
    fts AS (${fts})
    SELECT ${CAND_COLS}, vec.d AS vd, fts.r AS fr,${pr ? " fts.pool_rows, fts.pool_low," : ""}
           EXISTS (SELECT 1 FROM observation_entities e
                    WHERE e.observation_id = o.id AND e.key = ANY($9::text[])) AS entity_match
      FROM observations o
      LEFT JOIN vec ON vec.id = o.id
      LEFT JOIN fts ON fts.id = o.id
     WHERE o.id IN (SELECT id FROM vec UNION SELECT id FROM fts)`;
}

export type VectorMode = "none" | "exact" | "hnsw";

export function ftsQuery(terms: readonly string[]): string {
  return terms.filter((t) => /^[a-z0-9]+$/.test(t)).join(" | ");
}

/** Positional parameters for `buildCandidateSql` ($1…$10). */
export function candidateParams(
  sql: SQL,
  ps: ProjectScope,
  q: CandidateQuery,
  vector: VectorMode,
): unknown[] {
  return [
    ps.projectId,
    q.types ? pgArray(sql, q.types, "TEXT") : null,
    q.author ?? null,
    q.includeInvalid ?? false,
    q.queryVector ? vectorLiteral(q.queryVector) : null,
    q.modelId,
    ftsQuery(q.terms),
    q.limit,
    pgArray(sql, q.boostKeys ?? [], "TEXT"),
    vector === "hnsw" ? q.limit * HNSW_CHUNK_FACTOR : 1_000_000,
  ];
}

/** `SET LOCAL`s for the HNSW path (ef clamped to 1..1000). */
export async function hnswSettings(
  tx: Tx,
  efSearch: number,
  maxScanTuples?: number,
): Promise<void> {
  const ef = Math.max(1, Math.min(1000, Math.trunc(efSearch)));
  await tx.unsafe(`SET LOCAL hnsw.iterative_scan = relaxed_order`);
  await tx.unsafe(`SET LOCAL hnsw.ef_search = ${ef}`);
  if (maxScanTuples !== undefined && maxScanTuples > 0) {
    const n = Math.min(2_147_483_647, Math.trunc(maxScanTuples));
    await tx.unsafe(`SET LOCAL hnsw.max_scan_tuples = ${n}`);
  }
}

/** `work_mem` setting value for `mb` megabytes; `null` = leave the default. */
export function workMemValue(mb: number | undefined): string | null {
  return mb && mb > 0 ? `${Math.trunc(mb)}MB` : null;
}

/** Transaction-local settings for one search (never a session `SET`). */
export async function searchSettings(
  tx: Tx,
  vector: VectorMode,
  opts: SearchSqlOptions,
): Promise<void> {
  if (vector === "hnsw")
    await hnswSettings(tx, opts.efSearch, opts.maxScanTuples);
  const wm = workMemValue(opts.workMemMb);
  if (wm) await tx`SELECT set_config('work_mem', ${wm}, true)`;
}

export type SearchRow = CandRow & {
  vd: number | null;
  fr: number | null;
  pool_rows?: number | null;
  pool_low?: number | null;
};

const byDistance = (a: SearchRow, b: SearchRow) =>
  Number(a.vd) - Number(b.vd) ||
  a.created_at.getTime() - b.created_at.getTime() ||
  num(a.id) - num(b.id);
const byScore = (a: SearchRow, b: SearchRow) =>
  Number(b.fr) - Number(a.fr) ||
  a.created_at.getTime() - b.created_at.getTime() ||
  num(a.id) - num(b.id);

export const vectorList = (rows: SearchRow[]) =>
  rows
    .filter((r) => r.vd !== null)
    .sort(byDistance)
    .map(toCandidate);
const ftsList = (rows: SearchRow[]) =>
  rows
    .filter((r) => r.fr !== null)
    .sort(byScore)
    .map(toCandidate);

/**
 * The vector list, replaced by an exact scan of the filtered rows when the
 * HNSW iterative scan (bounded by `hnsw.max_scan_tuples`) came up short under
 * a type/author filter — a selective filter is exactly where the exact scan
 * is cheap. Validity alone never falls back: an exact scan of every valid row
 * of a large project is the cost the HNSW route exists to avoid.
 */
export async function vectorHalf(
  tx: Tx,
  sql: SQL,
  ps: ProjectScope,
  q: CandidateQuery,
  vector: VectorMode,
  rows: SearchRow[],
): Promise<{ vector: Candidate[]; vectorFallback?: true }> {
  const list = vectorList(rows);
  const filtered = (q.types?.length ?? 0) > 0 || q.author !== undefined;
  if (vector !== "hnsw" || list.length >= q.limit || !filtered) {
    return { vector: list };
  }
  const exact = (await tx.unsafe(
    buildCandidateSql({ vector: "exact", fts: false }),
    candidateParams(sql, ps, q, "exact"),
  )) as SearchRow[];
  const full = vectorList(exact);
  return full.length > list.length
    ? { vector: full, vectorFallback: true }
    : { vector: list };
}

export async function searchCandidates(
  sql: SQL,
  ps: ProjectScope,
  q: CandidateQuery,
  opts: SearchSqlOptions,
): Promise<CandidateLists> {
  const tsquery = ftsQuery(q.terms);
  return withScope(sql, ps, async (tx) => {
    const [p] =
      await tx`SELECT row_count, tsv_rows FROM projects WHERE project_id = ${ps.projectId}`;
    let vector: VectorMode = "none";
    if (q.queryVector) {
      vector =
        q.forcePlan ??
        (num(p?.row_count ?? 0) > opts.exactMaxRows ? "hnsw" : "exact");
    }
    await searchSettings(tx, vector, opts);
    const params = candidateParams(sql, ps, q, vector);
    const split =
      tsquery === ""
        ? null
        : await pruneSplit(
            tx,
            q,
            params.slice(0, 4),
            num(p?.tsv_rows ?? 0),
            opts.pruneMinRows,
          );
    if (!split) {
      const text = buildCandidateSql({ vector, fts: tsquery !== "" });
      const rows = (await tx.unsafe(text, params)) as SearchRow[];
      return {
        ...(await vectorHalf(tx, sql, ps, q, vector, rows)),
        fts: ftsList(rows),
        plan: vector,
      };
    }
    const rows = (await tx.unsafe(
      buildCandidateSql({ vector, fts: true, prune: true }),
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
    const vec = await vectorHalf(tx, sql, ps, q, vector, rows);
    if (accepted) {
      return {
        ...vec,
        fts: ftsList(rows),
        plan: vector,
        prune: "hit",
      };
    }
    // Fallback: the full keyword half only; the vector list stands.
    const full = (await tx.unsafe(
      buildCandidateSql({ vector: "none", fts: true }),
      candidateParams(sql, ps, q, "none"),
    )) as SearchRow[];
    return {
      ...vec,
      fts: ftsList(full),
      plan: vector,
      prune: "fallback",
    };
  });
}
