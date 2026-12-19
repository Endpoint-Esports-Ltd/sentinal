/**
 * Opt-in (search-pruning plan, Task 4): the BM25 keyword list of
 * `buildCandidateSql` equals a FROZEN copy of the statement as of schema V3
 * (stats from `projects`, tf subquery evaluated twice per term), over a
 * skewed generated corpus and 220 filtered queries. Any rewrite of the
 * statement for speed must keep this test green: same ids, same scores.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import { ftsQueries, seedFtsCorpus } from "../../testing/fts-corpus.js";
import { freshTenant, setupProject } from "../contract.js";
import { MODEL } from "../contract-search.js";
import { runMigrations } from "./migrate.js";
import { VALID_O, VIS_O } from "./reads.js";
import { buildCandidateSql, candidateParams } from "./search-sql.js";
import { createPgStorage } from "./storage.js";
import { withScope } from "./tx.js";

const env = pgTestEnv();

const FILTER_O = `o.project_id = $1 AND ${VIS_O}
         AND ($2::text[] IS NULL OR o.type = ANY($2::text[]))
         AND ($3::text IS NULL OR o.author = $3::text)
         AND ($4::boolean OR ${VALID_O})`;

/** The fts branch as of schema V3 — do not edit (it is the reference). */
const REFERENCE = `WITH fts AS (
  WITH qt AS (
         SELECT t, to_tsquery('simple', t) AS qs, to_tsquery('english', t) AS qe
           FROM (SELECT DISTINCT t FROM unnest(string_to_array($7, ' | ')) t
                  WHERE t <> '') x
       ),
       hit AS (
         SELECT o.id, o.created_at, o.tsv_simple, o.tsv_en FROM observations o
          WHERE ${FILTER_O}
            AND (o.tsv_simple @@ to_tsquery('simple', $7)
                 OR o.tsv_en @@ to_tsquery('english', $7))
       ),
       m AS (
         SELECT h.id, h.created_at, qt.t, length(h.tsv_simple)::float8 AS len
           FROM hit h JOIN qt ON h.tsv_simple @@ qt.qs OR h.tsv_en @@ qt.qe
       ),
       st AS (
         SELECT greatest(p.tsv_rows, 1)::float8 AS n,
                greatest(p.tsv_len_sum::float8 / greatest(p.tsv_rows, 1), 1) AS avgdl
           FROM projects p WHERE p.project_id = $1
       ),
       w AS (
         SELECT m.id, m.created_at, m.t,
                ln(1 + (st.n - df.df + 0.5) / (df.df + 0.5)) AS idf,
                1.2 * (0.25 + 0.75 * m.len / st.avgdl) AS kn
           FROM m JOIN (SELECT t, count(*)::float8 AS df FROM m GROUP BY t) df
             ON df.t = m.t
          CROSS JOIN st
       ),
       pool AS (
         SELECT id, created_at, array_agg(t) AS ts, array_agg(idf) AS idfs,
                max(kn) AS kn
           FROM w GROUP BY id, created_at
          ORDER BY sum(idf * 2.2 / (1 + kn)) DESC, created_at ASC, id ASC
          LIMIT $8 * 20
       )
       SELECT p.id,
              round(sum(x.idf * tf.tf * 2.2 / (tf.tf + p.kn))::numeric, 9)::float8 AS r
         FROM pool p
         JOIN observations o ON o.id = p.id
        CROSS JOIN LATERAL unnest(p.ts, p.idfs) AS x(t, idf)
        CROSS JOIN LATERAL (
          SELECT coalesce((SELECT array_length(u.positions, 1)
                             FROM unnest(o.tsv_simple) u WHERE u.lexeme = x.t), 1)::float8 AS tf
        ) tf
        GROUP BY p.id, p.created_at
        ORDER BY r DESC, p.created_at ASC, p.id ASC LIMIT $8)
SELECT id, r AS fr FROM fts
 WHERE $5::text IS NULL AND $6::text IS NOT NULL
   AND $9::text[] IS NOT NULL AND $10::bigint IS NOT NULL`;

describe.skipIf("skip" in env)("BM25 rescoring equivalence (Postgres)", () => {
  let pg: PgTestEnv;
  let app: SQL;

  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 2 });
  }, 60_000);

  afterAll(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  it("should return exactly the reference keyword list over 220 queries", async () => {
    const s = createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 });
    const tenant = freshTenant();
    const base = await setupProject(s, tenant, "alice");
    await seedFtsCorpus(app, tenant, base.projectId, 3000);
    const text = buildCandidateSql({ vector: "none", fts: true });
    let nonEmpty = 0;
    for (const c of ftsQueries(220)) {
      const ps = { ...base, subject: c.subject };
      const q = {
        queryVector: null,
        terms: c.terms,
        modelId: MODEL.modelKey,
        limit: 50,
        types: c.types,
        author: c.author,
        includeInvalid: c.includeInvalid,
      };
      const params = candidateParams(app, ps, q, "none");
      const [got, want] = await withScope(app, ps, async (tx) => {
        const key = (rows: { id: unknown; fr: unknown }[]) =>
          rows.map((r) => `${String(r.id)}:${String(r.fr)}`).sort();
        return [
          key(await tx.unsafe(text, params)),
          key(await tx.unsafe(REFERENCE, params)),
        ];
      });
      expect({ terms: c.terms, got }).toEqual({ terms: c.terms, got: want });
      if (want.length > 0) nonEmpty++;
    }
    expect(nonEmpty).toBeGreaterThan(180);
  }, 120_000);
});
