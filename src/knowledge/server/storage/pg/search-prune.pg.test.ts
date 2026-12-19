/**
 * Opt-in (search-pruning plan, Task 5): MaxScore pruning never changes the
 * keyword list. Over a skewed 5k-row corpus, `forcePrune: true` (pruned
 * when the exactness check holds, else the full statement) returns exactly
 * the `forcePrune: false` list for every query, and the accepted path is
 * taken often enough that the test cannot pass by always falling back.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import {
  CORPUS_AUTHORS,
  ftsQueries,
  rng,
  seedFtsCorpus,
  type FtsQueryCase,
} from "../../testing/fts-corpus.js";
import { freshTenant, setupProject } from "../contract.js";
import { MODEL, axisVector } from "../contract-search.js";
import type { CandidateQuery, ProjectScope } from "../types.js";
import { runMigrations } from "./migrate.js";
import { createPgStorage } from "./storage.js";

const env = pgTestEnv();

/** Two common terms plus 1–3 rare ones: the load suite's query shape. */
function pruneShapedQueries(n: number): FtsQueryCase[] {
  const r = rng(23);
  return Array.from({ length: n }, () => {
    const common = Array.from(
      { length: 1 + Math.floor(r() * 2) },
      () => `w${Math.floor(r() * 12)}`,
    );
    const rare = Array.from(
      { length: 1 + Math.floor(r() * 3) },
      () => `w${40 + Math.floor(r() * 120)}`,
    );
    const c: FtsQueryCase = {
      terms: [...rare, ...common],
      subject: CORPUS_AUTHORS[r() < 0.5 ? 0 : 1],
    };
    if (r() < 0.15) c.types = ["decision"];
    if (r() < 0.1) c.includeInvalid = true;
    return c;
  });
}

describe.skipIf("skip" in env)("BM25 MaxScore pruning (Postgres)", () => {
  let pg: PgTestEnv;
  let app: SQL;
  let base: ProjectScope;

  const storage = (pruneMinRows: number) =>
    createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100, pruneMinRows });

  const query = (c: FtsQueryCase, limit: number): CandidateQuery => ({
    queryVector: null,
    terms: c.terms,
    modelId: MODEL.modelKey,
    limit,
    types: c.types,
    author: c.author,
    includeInvalid: c.includeInvalid,
  });

  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 2 });
    const tenant = freshTenant();
    base = await setupProject(storage(0), tenant, "alice");
    await seedFtsCorpus(app, tenant, base.projectId, 5000, 31);
  }, 120_000);

  afterAll(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  it("should return the unpruned keyword list for every query", async () => {
    const s = storage(0);
    const cases = [
      ...pruneShapedQueries(160).map((c) => [c, 10, true] as const),
      ...ftsQueries(80, 41).map((c) => [c, 50, false] as const),
    ];
    const seen = { hit: 0, fallback: 0, off: 0 };
    let shapedHits = 0;
    for (const [c, limit, shaped] of cases) {
      const ps = { ...base, subject: c.subject };
      const pruned = await s.searchCandidates(ps, {
        ...query(c, limit),
        forcePrune: true,
      });
      const full = await s.searchCandidates(ps, {
        ...query(c, limit),
        forcePrune: false,
      });
      expect(full.prune).toBeUndefined();
      expect({ terms: c.terms, ids: pruned.fts.map((x) => x.id) }).toEqual({
        terms: c.terms,
        ids: full.fts.map((x) => x.id),
      });
      seen[pruned.prune ?? "off"]++;
      if (shaped && pruned.prune === "hit") shapedHits++;
    }
    // The accepted path must carry real weight on load-shaped queries, so
    // the equivalence above is not just the fallback agreeing with itself.
    expect(shapedHits).toBeGreaterThanOrEqual(160 * 0.3);
    expect(seen.fallback).toBeGreaterThan(0);
  }, 180_000);

  it("should keep the vector list when the keyword half falls back", async () => {
    const s = storage(0);
    let fallbacks = 0;
    for (const c of pruneShapedQueries(160)) {
      const ps = { ...base, subject: c.subject };
      const q = { ...query(c, 10), queryVector: axisVector(1) };
      const pruned = await s.searchCandidates(ps, { ...q, forcePrune: true });
      if (pruned.prune !== "fallback") continue;
      fallbacks++;
      const full = await s.searchCandidates(ps, { ...q, forcePrune: false });
      expect(pruned.fts.map((x) => x.id)).toEqual(full.fts.map((x) => x.id));
      expect(pruned.vector.map((x) => x.id)).toEqual(
        full.vector.map((x) => x.id),
      );
      if (fallbacks >= 5) break;
    }
    expect(fallbacks).toBeGreaterThan(0);
  }, 120_000);

  it("should prune only projects at or above pruneMinRows by default", async () => {
    const [c] = pruneShapedQueries(1);
    const ps = { ...base, subject: c!.subject };
    const small = await storage(10_000).searchCandidates(ps, query(c!, 10));
    expect(small.prune).toBeUndefined();
    const off = await storage(0).searchCandidates(ps, query(c!, 10));
    expect(off.prune).toBeUndefined();
    const large = await storage(1_000).searchCandidates(ps, query(c!, 10));
    expect(large.prune).toBeDefined();
  });
});
