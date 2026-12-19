#!/usr/bin/env bun
/**
 * Manual bench (search-pruning plan, Task 1): where the search database
 * stage spends its time on the load seed (`tests/load/seed.ts`), and what
 * exact-df MaxScore pruning would save. Not a test: the name keeps it out of
 * `bun test`. Single queries, no concurrency — a breakdown, not an SLO run.
 *
 *   bun src/knowledge/server/bench/search-explain.bench.ts \
 *     --url postgres://sentinal_load_app:…@127.0.0.1:55433/sentinal_load \
 *     [--admin-url <owner url, for --variant composite>] \
 *     [--variant global|composite] [--sizes 1000,10000,100000] [--queries 50] [--work-mem MB]
 *
 * `--variant composite` replaces the two global full-text GIN indexes with
 * `btree_gin` composites `(tenant_id, project_id, tsv)` for the run and
 * restores them afterwards. Use it on a bench database only.
 *
 * Every statement runs as the app role inside a `withScope` transaction, so
 * RLS shapes the plans exactly as in production. Prints JSON (ms).
 */
import { parseArgs } from "node:util";
import { SQL } from "bun";
import { DEFAULT_MODEL, vectorModelKey } from "../../../retrieval/models.js";
import { CANDIDATES, searchTerms } from "../search/pipeline.js";
import { VALID_O, VIS_O } from "../storage/pg/reads.js";
import {
  BM25_POOL_FACTOR,
  buildCandidateSql,
  ftsQuery,
  searchSettings,
  HNSW_CHUNK_FACTOR,
} from "../storage/pg/search-sql.js";
import { pgArray, withScope, type Tx } from "../storage/pg/tx.js";
import type { ProjectScope } from "../storage/types.js";
import { percentiles, type Percentiles } from "./stats.js";
import { projectId, queries, vector } from "../../../../tests/load/seed.js";

const TENANT = "load";
const SUBJECT = "load-seed";
const EXACT_MAX_ROWS = 30_000;
const EF_SEARCH = 100;
/** A term is common above this share of the project's rows (plan default). */
const PRUNE_DF_RATIO = 0.05;
const MODEL_KEY = vectorModelKey(DEFAULT_MODEL, DEFAULT_MODEL.dtype);

/** `FILTER_O` of search-sql.ts with the same positional parameters $1…$4. */
const FILTER = `o.project_id = $1 AND ${VIS_O}
  AND ($2::text[] IS NULL OR o.type = ANY($2::text[]))
  AND ($3::text IS NULL OR o.author = $3::text)
  AND ($4::boolean OR ${VALID_O})`;
const MATCH = (p: string) =>
  `(o.tsv_simple @@ to_tsquery('simple', ${p}) OR o.tsv_en @@ to_tsquery('english', ${p}))`;
const BASE = (pid: string) => [pid, null, null, false];

const COUNT_SQL = `SELECT count(*)::int AS n FROM observations o WHERE ${FILTER} AND ${MATCH("$5")}`;
const M_SQL = `WITH qt AS (SELECT t, to_tsquery('simple', t) qs, to_tsquery('english', t) qe
                             FROM unnest($6::text[]) t),
  hit AS (SELECT o.tsv_simple, o.tsv_en FROM observations o WHERE ${FILTER} AND ${MATCH("$5")})
  SELECT count(*)::int AS n FROM hit h JOIN qt ON h.tsv_simple @@ qt.qs OR h.tsv_en @@ qt.qe`;
const ST_SQL = `SELECT count(*)::float8 AS n, greatest(avg(length(o.tsv_simple)), 1)::float8 AS avgdl
  FROM observations o WHERE ${FILTER}`;
/**
 * Pruned pass 1: `hit` on the rare terms only, every term scored with its
 * exact idf, the stored-stats avgdl. Returns the pool size and its lowest
 * pass-1 score (rounded like search-sql.ts) for the exactness check.
 */
const PRUNED_SQL = `WITH qt AS (
    SELECT t, idf, to_tsquery('simple', t) qs, to_tsquery('english', t) qe
      FROM unnest($6::text[], $7::text[]::float8[]) x(t, idf)),
  hit AS (SELECT o.id, o.created_at, o.tsv_simple, o.tsv_en FROM observations o
           WHERE ${FILTER} AND ${MATCH("$5")}),
  m AS (SELECT h.id, h.created_at, qt.idf, length(h.tsv_simple)::float8 AS len
          FROM hit h JOIN qt ON h.tsv_simple @@ qt.qs OR h.tsv_en @@ qt.qe),
  pool AS (SELECT id, sum(idf * 2.2 / (1 + 1.2 * (0.25 + 0.75 * len / $8))) AS s
             FROM m GROUP BY id, created_at
            ORDER BY s DESC, created_at ASC, id ASC LIMIT $9)
  SELECT count(*)::int AS n, coalesce(min(round(s::numeric, 9)), 0)::float8 AS lo FROM pool`;

interface Args {
  url: string;
  adminUrl?: string;
  variant: "global" | "composite";
  sizes: number[];
  queries: number;
  workMemMb: number;
}

function args(): Args {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      "admin-url": { type: "string" },
      variant: { type: "string", default: "global" },
      sizes: { type: "string", default: "1000,10000,100000" },
      queries: { type: "string", default: "50" },
      "work-mem": { type: "string", default: "0" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help || !values.url) {
    console.error(
      "usage: search-explain.bench.ts --url <app url> [--admin-url <owner url>] [--variant global|composite] [--sizes a,b] [--queries n] [--work-mem MB]",
    );
    process.exit(values.help ? 0 : 2);
  }
  const variant = values.variant === "composite" ? "composite" : "global";
  if (variant === "composite" && !values["admin-url"]) {
    console.error("--variant composite needs --admin-url");
    process.exit(2);
  }
  return {
    url: values.url,
    adminUrl: values["admin-url"],
    variant,
    sizes: values.sizes!.split(",").map(Number),
    queries: Number(values.queries),
    workMemMb: Number(values["work-mem"]),
  };
}

async function timed<T>(fn: () => Promise<T>): Promise<[T, number]> {
  const t0 = performance.now();
  const v = await fn();
  return [v, performance.now() - t0];
}

/** idf as in search-sql.ts. */
function idf(n: number, df: number): number {
  return Math.log(1 + (n - df + 0.5) / (df + 0.5));
}

interface QueryResult {
  full: number;
  fts: number;
  vec: number;
  hit: number;
  m: number;
  st: number;
  df: number;
  pruned: number | null;
  hits: number;
  rareHits: number | null;
  accepted: boolean;
}

type Row = Record<string, unknown>;

async function measure(
  tx: Tx,
  pid: string,
  rows: number,
  q: string,
  qv: string,
  workMemMb: number,
): Promise<QueryResult> {
  const terms = searchTerms(q);
  const tsq = ftsQuery(terms);
  const plan = rows > EXACT_MAX_ROWS ? "hnsw" : "exact";
  await searchSettings(tx, plan, {
    exactMaxRows: EXACT_MAX_ROWS,
    efSearch: EF_SEARCH,
    workMemMb,
  });
  const params = [
    ...BASE(pid),
    qv,
    MODEL_KEY,
    tsq,
    CANDIDATES,
    pgArray(tx, [], "TEXT"),
    plan === "hnsw" ? CANDIDATES * HNSW_CHUNK_FACTOR : 1_000_000,
  ];
  const run = (sql: string, p: unknown[]) =>
    tx.unsafe(sql, p) as Promise<Row[]>;
  const [, full] = await timed(() =>
    run(buildCandidateSql({ vector: plan, fts: true }), params),
  );
  const [, fts] = await timed(() =>
    run(buildCandidateSql({ vector: "none", fts: true }), params),
  );
  const [, vec] = await timed(() =>
    run(buildCandidateSql({ vector: plan, fts: false }), params),
  );
  const [[h], hit] = await timed(() => run(COUNT_SQL, [...BASE(pid), tsq]));
  const [, m] = await timed(() =>
    run(M_SQL, [...BASE(pid), tsq, pgArray(tx, terms, "TEXT")]),
  );
  const [[stRow], st] = await timed(() => run(ST_SQL, BASE(pid)));
  const n = Number(stRow!.n);
  const avgdl = Number(stRow!.avgdl);
  const dfs: number[] = [];
  const [, df] = await timed(async () => {
    for (const t of terms) {
      const [r] = await run(COUNT_SQL, [...BASE(pid), t]);
      dfs.push(Number(r!.n));
    }
  });
  const rare = terms.filter((_, i) => dfs[i]! / n <= PRUNE_DF_RATIO);
  const common = terms.filter((_, i) => dfs[i]! / n > PRUNE_DF_RATIO);
  const pool = CANDIDATES * BM25_POOL_FACTOR;
  let pruned: number | null = null;
  let rareHits: number | null = null;
  let accepted = false;
  if (rare.length > 0 && common.length > 0 && terms.length > 1) {
    const idfs = dfs.map((d) => idf(n, d));
    const [[pr], t] = await timed(() =>
      run(PRUNED_SQL, [
        ...BASE(pid),
        ftsQuery(rare),
        pgArray(tx, terms, "TEXT"),
        pgArray(tx, idfs.map(String), "TEXT"),
        avgdl,
        pool,
      ]),
    );
    pruned = t;
    rareHits = Number(pr!.n);
    const ub = common.reduce(
      (s, c) => s + (idfs[terms.indexOf(c)]! * 2.2) / 1.3,
      0,
    );
    accepted = rareHits >= pool && Number(pr!.lo) > ub + 1e-9;
  }
  return {
    full,
    fts,
    vec,
    hit,
    m,
    st,
    df,
    pruned,
    hits: Number(h!.n),
    rareHits,
    accepted,
  };
}

const SCOPED = [
  ["observations_tsv_simple", "tsv_simple"],
  ["observations_tsv_en", "tsv_en"],
] as const;

async function swapIndexes(
  adminUrl: string,
  to: "composite" | "global",
): Promise<void> {
  const admin = new SQL({ url: adminUrl, max: 1 });
  try {
    if (to === "composite") {
      await admin.unsafe("CREATE EXTENSION IF NOT EXISTS btree_gin");
    }
    for (const [name, col] of SCOPED) {
      if (to === "composite") {
        await admin.unsafe(
          `CREATE INDEX IF NOT EXISTS ${name}_scoped ON observations USING gin (tenant_id, project_id, ${col})`,
        );
        await admin.unsafe(`DROP INDEX IF EXISTS ${name}`);
      } else {
        await admin.unsafe(
          `CREATE INDEX IF NOT EXISTS ${name} ON observations USING gin (${col})`,
        );
        await admin.unsafe(`DROP INDEX IF EXISTS ${name}_scoped`);
      }
    }
    await admin.unsafe("ANALYZE observations");
  } finally {
    await admin.close();
  }
}

type Summary = Record<string, Percentiles | number | string>;

function summarize(rs: QueryResult[], rows: number, plan: string): Summary {
  const pick = (k: keyof QueryResult) =>
    percentiles(
      rs.map((r) => r[k]).filter((v): v is number => typeof v === "number"),
    );
  const tried = rs.filter((r) => r.pruned !== null);
  return {
    rows,
    vectorPlan: plan,
    full: pick("full"),
    ftsOnly: pick("fts"),
    vectorOnly: pick("vec"),
    hit: pick("hit"),
    hitPlusM: pick("m"),
    st: pick("st"),
    dfAllTerms: pick("df"),
    prunedPass1: pick("pruned"),
    hitRows: pick("hits"),
    rarePoolRows: pick("rareHits"),
    pruneTried: tried.length,
    pruneAccepted: tried.filter((r) => r.accepted).length,
  };
}

async function main(): Promise<void> {
  const a = args();
  if (a.variant === "composite") await swapIndexes(a.adminUrl!, "composite");
  const sql = new SQL({ url: a.url, max: 1 });
  const out: Record<string, Summary> = {};
  try {
    const qs = queries(a.queries);
    let seed = 1;
    const r = () => {
      seed = (seed * 16807) % 2147483647;
      return seed / 2147483647;
    };
    const vecs = qs.map((_, i) => vector(i % 64, r));
    for (const size of a.sizes) {
      const pid = projectId(size);
      const ps: ProjectScope = {
        tenantId: TENANT,
        subject: SUBJECT,
        projectId: pid,
        namespace: "default",
      };
      const plan = size > EXACT_MAX_ROWS ? "hnsw" : "exact";
      // Warm-up pass (the load suite measures a warm server), then measure.
      for (const pass of ["warm", "measure"] as const) {
        const rs: QueryResult[] = [];
        for (let i = 0; i < qs.length; i++) {
          rs.push(
            await withScope(sql, ps, (tx) =>
              measure(tx, pid, size, qs[i]!, vecs[i]!, a.workMemMb),
            ),
          );
        }
        if (pass === "measure") out[String(size)] = summarize(rs, size, plan);
      }
      console.error(`measured ${size}`);
    }
  } finally {
    await sql.close();
    if (a.variant === "composite") await swapIndexes(a.adminUrl!, "global");
  }
  console.log(
    JSON.stringify(
      { variant: a.variant, queries: a.queries, results: out },
      null,
      2,
    ),
  );
}

if (import.meta.main) await main();
