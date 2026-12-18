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
 * chunk rows than needed and max-pooling them per observation.
 */
import type { SQL } from "bun";
import type { CandidateLists, CandidateQuery, ProjectScope } from "../types.js";
import { VALID_O, VIS_O } from "./reads.js";
import { CAND_COLS, toCandidate, type CandRow } from "./rows.js";
import { num, pgArray, vectorLiteral, withScope, type Tx } from "./tx.js";

export interface SearchSqlOptions {
  exactMaxRows: number;
  efSearch: number;
}

/** Chunk rows fetched from HNSW before grouping by observation. */
export const HNSW_CHUNK_FACTOR = 4;

export function buildCandidateSql(o: {
  vector: "none" | "exact" | "hnsw";
  fts: boolean;
}): string {
  const vchunks =
    o.vector === "none"
      ? `SELECT NULL::bigint AS observation_id, NULL::float8 AS d
           WHERE false AND $5::text IS NULL AND $6::text IS NULL AND $10::bigint IS NULL`
      : `SELECT v.observation_id,
                ${o.vector === "exact" ? "(v.embedding <=> $5::halfvec) + 0" : "v.embedding <=> $5::halfvec"} AS d
           FROM observation_vectors v
          WHERE v.project_id = $1 AND v.model_id = $6
          ORDER BY d LIMIT $10`;
  // Rank and tie order tuned against the eval's bm25 reference (Phase 2
  // plan, deviation 13): English ts_rank normalized by log length; equal
  // scores oldest first (freshness re-ranks by age later in the pipeline).
  // The vector list breaks distance ties the same way.
  const fts = o.fts
    ? `SELECT b.id, ts_rank(b.tsv_en, qe, 1) AS r
         FROM base b, to_tsquery('simple', $7) qs, to_tsquery('english', $7) qe
        WHERE b.tsv_simple @@ qs OR b.tsv_en @@ qe
        ORDER BY r DESC, b.created_at ASC, b.id ASC LIMIT $8`
    : `SELECT NULL::bigint AS id, NULL::float8 AS r WHERE false AND $7::text IS NULL`;
  return `WITH base AS (
      SELECT o.* FROM observations o
       WHERE o.project_id = $1 AND ${VIS_O}
         AND ($2::text[] IS NULL OR o.type = ANY($2::text[]))
         AND ($3::text IS NULL OR o.author = $3::text)
         AND ($4::boolean OR ${VALID_O})
    ),
    vchunks AS (${vchunks}),
    vec AS (
      SELECT b.id, min(c.d) AS d FROM vchunks c JOIN base b ON b.id = c.observation_id
       GROUP BY b.id, b.created_at ORDER BY d, b.created_at, b.id LIMIT $8
    ),
    fts AS (${fts})
    SELECT ${CAND_COLS}, vec.d AS vd, fts.r AS fr,
           EXISTS (SELECT 1 FROM observation_entities e
                    WHERE e.observation_id = o.id AND e.key = ANY($9::text[])) AS entity_match
      FROM base o
      LEFT JOIN vec ON vec.id = o.id
      LEFT JOIN fts ON fts.id = o.id
     WHERE vec.id IS NOT NULL OR fts.id IS NOT NULL`;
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
export async function hnswSettings(tx: Tx, efSearch: number): Promise<void> {
  const ef = Math.max(1, Math.min(1000, Math.trunc(efSearch)));
  await tx.unsafe(`SET LOCAL hnsw.iterative_scan = relaxed_order`);
  await tx.unsafe(`SET LOCAL hnsw.ef_search = ${ef}`);
}

export async function searchCandidates(
  sql: SQL,
  ps: ProjectScope,
  q: CandidateQuery,
  opts: SearchSqlOptions,
): Promise<CandidateLists> {
  const tsquery = ftsQuery(q.terms);
  return withScope(sql, ps, async (tx) => {
    let vector: VectorMode = "none";
    if (q.queryVector) {
      const [p] =
        await tx`SELECT row_count FROM projects WHERE project_id = ${ps.projectId}`;
      vector = num(p?.row_count ?? 0) > opts.exactMaxRows ? "hnsw" : "exact";
    }
    if (vector === "hnsw") {
      await hnswSettings(tx, opts.efSearch);
    }
    const text = buildCandidateSql({ vector, fts: tsquery !== "" });
    const params = candidateParams(sql, ps, q, vector);
    const rows = (await tx.unsafe(text, params)) as (CandRow & {
      vd: number | null;
      fr: number | null;
    })[];
    const vec = rows
      .filter((r) => r.vd !== null)
      .sort(
        (a, b) =>
          Number(a.vd) - Number(b.vd) ||
          a.created_at.getTime() - b.created_at.getTime() ||
          num(a.id) - num(b.id),
      );
    const fts = rows
      .filter((r) => r.fr !== null)
      .sort(
        (a, b) =>
          Number(b.fr) - Number(a.fr) ||
          a.created_at.getTime() - b.created_at.getTime() ||
          num(a.id) - num(b.id),
      );
    return { vector: vec.map(toCandidate), fts: fts.map(toCandidate) };
  });
}
