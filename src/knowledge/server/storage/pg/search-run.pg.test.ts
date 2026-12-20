/**
 * Opt-in (10k-latency plan, Task 1): `searchCandidates` runs the vector half
 * and the keyword half in two transactions AT ONCE, settles both before it
 * answers, and keeps the MaxScore hit/fallback decision of the old combined
 * statement. Concurrency is proven with a barrier both halves must reach:
 * serial halves can never meet it, so that version times out every time.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import {
  CORPUS_AUTHORS,
  rng,
  seedFtsCorpus,
  type FtsQueryCase,
} from "../../testing/fts-corpus.js";
import { freshTenant, setupProject } from "../contract.js";
import { MODEL, axisVector } from "../contract-search.js";
import type { CandidateQuery, ProjectScope } from "../types.js";
import { runMigrations } from "./migrate.js";
import { acceptPruned, pruneSplit } from "./search-prune.js";
import {
  BM25_POOL_FACTOR,
  buildCandidateSql,
  candidateParams,
} from "./search-sql.js";
import { createPgStorage, type PgStorageOptions } from "./storage.js";
import { num, pgArray, withScope } from "./tx.js";

const env = pgTestEnv();

/** Rare + common terms (the load shape), so both prune outcomes occur. */
function shaped(n: number): FtsQueryCase[] {
  const r = rng(29);
  return Array.from({ length: n }, () => ({
    terms: [
      ...Array.from({ length: 1 + Math.floor(r() * 3) }, () => {
        return `w${40 + Math.floor(r() * 120)}`;
      }),
      ...Array.from({ length: 1 + Math.floor(r() * 2) }, () => {
        return `w${Math.floor(r() * 12)}`;
      }),
    ],
    subject: CORPUS_AUTHORS[r() < 0.5 ? 0 : 1],
  }));
}

/** Resolves once `n` callers arrived; rejects after `ms` (serial code). */
function barrier(n: number, ms: number) {
  let arrived = 0;
  let open!: () => void;
  const met = new Promise<void>((res) => (open = res));
  return async () => {
    if (++arrived >= n) open();
    let timer: Timer | undefined;
    await Promise.race([
      met,
      new Promise<never>((_, rej) => {
        timer = setTimeout(() => rej(new Error("halves not concurrent")), ms);
      }),
    ]).finally(() => clearTimeout(timer));
  };
}

describe.skipIf("skip" in env)("parallel search halves (Postgres)", () => {
  let pg: PgTestEnv;
  let app: SQL;
  let base: ProjectScope;

  const storage = (extra: Partial<PgStorageOptions> = {}) =>
    createPgStorage(app, {
      exactMaxRows: 30_000,
      efSearch: 100,
      pruneMinRows: 0,
      ...extra,
    });
  const query = (c: FtsQueryCase, limit = 10): CandidateQuery => ({
    queryVector: axisVector(1),
    terms: c.terms,
    modelId: MODEL.modelKey,
    limit,
  });

  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 4 });
    const tenant = freshTenant();
    base = await setupProject(storage(), tenant, "alice");
    await seedFtsCorpus(app, tenant, base.projectId, 2000, 37);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  it("should run the vector and keyword halves concurrently", async () => {
    const meet = barrier(2, 3000);
    const halves: string[] = [];
    const s = storage({
      halfBarrier: async (half) => {
        halves.push(half);
        await meet();
      },
    });
    const [c] = shaped(1);
    const out = await s.searchCandidates(base, query(c!));
    expect(halves.sort()).toEqual(["keyword", "vector"]);
    expect(out.plan).toBe("exact");
  }, 30_000);

  it("should settle both halves before rejecting", async () => {
    let keywordDone = false;
    const s = storage({
      halfBarrier: async (half) => {
        if (half === "vector") throw new Error("vector half failed");
        await Bun.sleep(300);
        keywordDone = true;
      },
    });
    const [c] = shaped(1);
    await expect(s.searchCandidates(base, query(c!))).rejects.toThrow(
      "vector half failed",
    );
    expect(keywordDone).toBe(true);
  }, 30_000);

  it("should settle the vector half when the keyword half fails", async () => {
    let vectorDone = false;
    const s = storage({
      halfBarrier: async (half) => {
        if (half === "keyword") throw new Error("keyword half failed");
        await Bun.sleep(300);
        vectorDone = true;
      },
    });
    const [c] = shaped(1);
    await expect(s.searchCandidates(base, query(c!))).rejects.toThrow(
      "keyword half failed",
    );
    expect(vectorDone).toBe(true);
  }, 30_000);

  it("should give the keyword-only pruned statement the combined statement's pool stats", async () => {
    // Empty pool (the rare term matches nothing), short pool (a rare term
    // matching fewer than limit × BM25_POOL_FACTOR rows), and shaped ones.
    const cases: FtsQueryCase[] = [
      { terms: ["zzznomatch", "w1", "w2"], subject: CORPUS_AUTHORS[0] },
      { terms: ["w159", "w3"], subject: CORPUS_AUTHORS[0] },
      ...shaped(20),
    ];
    const kinds = { empty: 0, short: 0 };
    for (const c of cases) {
      const ps = { ...base, subject: c.subject };
      const q = { ...query(c), forcePrune: true };
      const stats = await withScope(app, ps, async (tx) => {
        const [p] =
          await tx`SELECT tsv_rows FROM projects WHERE project_id = ${ps.projectId}`;
        const params = candidateParams(app, ps, q, "exact");
        const split = await pruneSplit(
          tx,
          q,
          params.slice(0, 4),
          num(p?.tsv_rows ?? 0),
          0,
        );
        if (!split) return null;
        const extra = [
          split.rareQuery,
          pgArray(app, split.terms, "TEXT"),
          pgArray(app, split.dfs, "BIGINT"),
          split.n,
        ];
        const read = async (vector: "exact" | "none") => {
          const rows = (await tx.unsafe(
            buildCandidateSql({ vector, fts: true, prune: true }),
            [...candidateParams(app, ps, q, vector), ...extra],
          )) as Record<string, unknown>[];
          const head = rows.find((r) => r.pool_rows != null);
          return {
            rows: num(head?.pool_rows ?? 0),
            low: head?.pool_low == null ? null : Number(head.pool_low),
          };
        };
        return { combined: await read("exact"), alone: await read("none") };
      });
      if (!stats) continue;
      expect({ terms: c.terms, ...stats.alone }).toEqual({
        terms: c.terms,
        ...stats.combined,
      });
      if (stats.alone.rows === 0) kinds.empty++;
      else if (stats.alone.rows < q.limit * BM25_POOL_FACTOR) kinds.short++;
    }
    expect(kinds.empty).toBeGreaterThan(0);
    expect(kinds.short).toBeGreaterThan(0);
  }, 120_000);

  it("should run one half only when the query has no vector or no terms", async () => {
    const halves: string[] = [];
    const s = storage({
      halfBarrier: async (half) => {
        halves.push(half);
      },
    });
    const [c] = shaped(1);
    await s.searchCandidates(base, { ...query(c!), queryVector: null });
    await s.searchCandidates(base, { ...query(c!), terms: [] });
    expect(halves).toEqual(["keyword", "vector"]);
  }, 30_000);

  it("should keep the combined statement's prune decision for every query", async () => {
    const s = storage();
    const seen = { hit: 0, fallback: 0 };
    for (const c of shaped(80)) {
      const ps = { ...base, subject: c.subject };
      const q = { ...query(c), forcePrune: true };
      // The old path: one statement with both halves and the pruned
      // keyword half, its pool stats read from whichever row carries them.
      const expected = await withScope(app, ps, async (tx) => {
        const params = candidateParams(app, ps, q, "exact");
        const [p] =
          await tx`SELECT tsv_rows FROM projects WHERE project_id = ${ps.projectId}`;
        const split = await pruneSplit(
          tx,
          q,
          params.slice(0, 4),
          num(p?.tsv_rows ?? 0),
          0,
        );
        if (!split) return undefined;
        const rows = (await tx.unsafe(
          buildCandidateSql({ vector: "exact", fts: true, prune: true }),
          [
            ...params,
            split.rareQuery,
            pgArray(app, split.terms, "TEXT"),
            pgArray(app, split.dfs, "BIGINT"),
            split.n,
          ],
        )) as Record<string, unknown>[];
        const head = rows.find((r) => r.pool_rows != null);
        return acceptPruned({
          rows: num(head?.pool_rows ?? 0),
          low: head?.pool_low == null ? null : Number(head.pool_low),
          pool: q.limit * BM25_POOL_FACTOR,
          bound: split.bound,
        })
          ? "hit"
          : "fallback";
      });
      const got = await s.searchCandidates(ps, q);
      expect({ terms: c.terms, prune: got.prune }).toEqual({
        terms: c.terms,
        prune: expected,
      });
      if (got.prune) seen[got.prune]++;
    }
    expect(seen.hit).toBeGreaterThan(0);
    expect(seen.fallback).toBeGreaterThan(0);
  }, 180_000);
});
