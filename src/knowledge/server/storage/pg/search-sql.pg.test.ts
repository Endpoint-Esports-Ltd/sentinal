/**
 * Opt-in: the hybrid candidate statement on Postgres — FTS before
 * embedding, the vector half after, and the size-routed plans (EXPLAIN as
 * the app role, RLS active).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import { searchProject } from "../../search/pipeline.js";
import { as, freshTenant, input, setupProject } from "../contract.js";
import { MODEL, axisVector } from "../contract-search.js";
import { embedQueueScope, jobScope, type ProjectScope } from "../types.js";
import { runMigrations } from "./migrate.js";
import {
  buildCandidateSql,
  candidateParams,
  hnswSettings,
  searchSettings,
  vectorHalf,
  vectorList,
  type SearchRow,
  type VectorMode,
} from "./search-sql.js";
import { createPgStorage } from "./storage.js";
import { withScope } from "./tx.js";

const env = pgTestEnv();
const skip = "skip" in env;

describe.skipIf(skip)("Postgres hybrid candidates", () => {
  let pg: PgTestEnv;
  let app: SQL;
  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 4 });
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  const storage = () =>
    createPgStorage(app, { exactMaxRows: 5, efSearch: 100 });

  async function embedAll(tenant: string, vec: (id: number) => Float32Array) {
    const s = storage();
    const jobs = (await s.claimEmbedJobs(embedQueueScope(), 1000)).filter(
      (j) => j.tenantId === tenant,
    );
    for (const j of jobs) {
      await s.storeVectors(
        jobScope(j),
        j.observationId,
        [vec(j.observationId)],
        MODEL,
      );
    }
  }

  it("should find by identifier before embedding and by vector after", async () => {
    const s = storage();
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    const r = await s.createObservation(
      ps,
      input({ title: "readSidecarPort falls back", content: "to HTTP" }),
    );
    if (r.status !== "created") throw new Error("unexpected");
    const embedder = { ...fakeEmbedderFor(axisVector(7, 0.2)) };
    const before = await searchProject({
      storage: s,
      embedder: null,
      ps,
      req: { query: "readSidecarPort", limit: 5 },
    });
    expect(before.degraded).toBe("fts-only");
    expect(before.results.map((x) => x.id)).toEqual([r.observation.id]);
    await embedAll(tenant, () => axisVector(7));
    // A paraphrase with no shared terms: only the vector half can find it.
    const after = await searchProject({
      storage: s,
      embedder,
      ps,
      req: { query: "connection fallback behaviour", limit: 5 },
    });
    expect(after.degraded).toBeUndefined();
    expect(after.results.map((x) => x.id)).toEqual([r.observation.id]);
  });

  it("should rank FTS by BM25: a rare term outranks more common matches", async () => {
    const s = storage();
    const ps = await setupProject(s, freshTenant(), "alice");
    const make = async (title: string, content: string) => {
      const r = await s.createObservation(ps, input({ title, content }));
      if (r.status !== "created") throw new Error("unexpected");
      return r.observation.id;
    };
    for (let i = 0; i < 10; i++) {
      await make(`Deploy config step ${i}`, "deploy the config to staging");
    }
    const rare = await make("Notes on xyzzyq", "the xyzzyq flag is off");
    const lists = await s.searchCandidates(ps, {
      queryVector: null,
      terms: ["xyzzyq", "deploy", "config"],
      modelId: MODEL.modelKey,
      limit: 20,
    });
    // ts_rank (no IDF) put the ten two-term rows first; BM25's IDF does not.
    expect(lists.fts[0]?.id).toBe(rare);
    expect(lists.fts).toHaveLength(11);
  });

  it("should rank FTS by BM25 with ties oldest first", async () => {
    const s = storage();
    const ps = await setupProject(s, freshTenant(), "alice");
    const make = async (title: string, timestamp: number) => {
      const r = await s.createObservation(
        ps,
        input({ title, content: "seen in staging", timestamp }),
      );
      if (r.status !== "created") throw new Error("unexpected");
      return r.observation.id;
    };
    const one = await make("refresh token only", 1_000);
    const old = await make("AuthError refresh token reused", 2_000);
    const twin = await make("AuthError refresh token reused", 3_000);
    const lists = await s.searchCandidates(ps, {
      queryVector: null,
      terms: ["autherror", "refresh", "token", "reused"],
      modelId: MODEL.modelKey,
      limit: 10,
    });
    expect(lists.fts.map((c) => c.id)).toEqual([old, twin, one]);
  });

  it("should rerank the BM25 pool by term frequency", async () => {
    const s = storage();
    const ps = await setupProject(s, freshTenant(), "alice");
    const make = async (title: string, timestamp: number) => {
      const r = await s.createObservation(
        ps,
        input({ title, content: "one two", timestamp }),
      );
      if (r.status !== "created") throw new Error("unexpected");
      return r.observation.id;
    };
    // Same distinct-lexeme length; the older row would win a tie.
    const once = await make("quuxle note", 1_000);
    const thrice = await make("quuxle quuxle quuxle note", 2_000);
    const lists = await s.searchCandidates(ps, {
      queryVector: null,
      terms: ["quuxle"],
      modelId: MODEL.modelKey,
      limit: 10,
    });
    expect(lists.fts.map((c) => c.id)).toEqual([thrice, once]);
  });

  it("should take N and avgdl from the project's stored statistics", async () => {
    const s = storage();
    const ps = await setupProject(s, freshTenant(), "alice");
    for (let i = 0; i < 4; i++) {
      await s.createObservation(ps, input({ title: `zorblat note ${i}` }));
    }
    const q = {
      queryVector: null,
      terms: ["zorblat"],
      modelId: MODEL.modelKey,
      limit: 10,
    };
    const score = () =>
      withScope(app, ps, async (tx) => {
        const rows = await tx.unsafe(
          buildCandidateSql({ vector: "none", fts: true }),
          candidateParams(app, ps, q, "none"),
        );
        return Number(rows[0].fr);
      });
    const before = await score();
    // N grows → the term's idf grows, so the score does too. A per-query
    // count of the visible rows would not see this.
    const su = new SQL({ url: pg.superUrl, max: 1 });
    try {
      await su`UPDATE projects SET tsv_rows = tsv_rows + 1000,
        tsv_len_sum = tsv_len_sum + 1000 * (tsv_len_sum / tsv_rows)
        WHERE tenant_id = ${ps.tenantId} AND project_id = ${ps.projectId}`;
    } finally {
      await su.close();
    }
    expect(await score()).toBeGreaterThan(before);
  });

  it("should set work_mem for the search transaction only", async () => {
    const s = createPgStorage(app, {
      exactMaxRows: 5,
      efSearch: 100,
      workMemMb: 24,
    });
    const ps = await setupProject(s, freshTenant(), "alice");
    const one = new SQL({ url: pg.appUrl, max: 1 });
    try {
      const [d] = await one`SELECT current_setting('work_mem') AS v`;
      const inside = await withScope(one, ps, async (tx) => {
        await searchSettings(tx, "none", {
          exactMaxRows: 5,
          efSearch: 100,
          workMemMb: 24,
        });
        const [r] = await tx`SELECT current_setting('work_mem') AS v`;
        return r.v;
      });
      expect(inside).toBe("24MB");
      const [after] = await one`SELECT current_setting('work_mem') AS v`;
      expect(after.v).toBe(d.v);
    } finally {
      await one.close();
    }
  });

  it("should never materialize the project's rows (load: 100k-row projects)", async () => {
    const s = storage();
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    for (let i = 0; i < 10; i++) {
      await s.createObservation(ps, input({ title: `row ${i} deploy` }));
    }
    for (const mode of ["exact", "hnsw"] as const) {
      const plan = await withScope(app, ps, async (tx) => {
        if (mode === "hnsw") await hnswSettings(tx, 100);
        const q = {
          queryVector: axisVector(3),
          terms: ["deploy", "row"],
          modelId: MODEL.modelKey,
          limit: 10,
        };
        const rows = await tx.unsafe(
          `EXPLAIN ${buildCandidateSql({ vector: mode, fts: true })}`,
          candidateParams(app, ps, q, mode),
        );
        return rows
          .map((r: Record<string, string>) => r["QUERY PLAN"])
          .join("\n");
      });
      expect(plan).not.toContain("CTE Scan on base");
    }
  });

  it("should order equal vector distances oldest first", async () => {
    const s = storage();
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    const ids: number[] = [];
    // Inserted newest first, so insertion order and age disagree.
    for (const timestamp of [3_000, 2_000, 1_000]) {
      const r = await s.createObservation(
        ps,
        input({ title: `twin ${timestamp}`, timestamp }),
      );
      if (r.status !== "created") throw new Error("unexpected");
      ids.push(r.observation.id);
    }
    await embedAll(tenant, () => axisVector(5));
    const lists = await s.searchCandidates(ps, {
      queryVector: axisVector(5, 0.3),
      terms: [],
      modelId: MODEL.modelKey,
      limit: 10,
    });
    expect(lists.vector.map((c) => c.id)).toEqual([...ids].reverse());
  });

  async function explain(ps: ProjectScope, mode: VectorMode): Promise<string> {
    return withScope(app, ps, async (tx) => {
      // At test scale the planner prefers the B-tree on cost; forbidding a
      // sort shows whether an ordered HNSW scan is POSSIBLE for the statement.
      await tx.unsafe(`SET LOCAL enable_sort = off`);
      if (mode === "hnsw") await hnswSettings(tx, 100);
      const q = {
        queryVector: axisVector(3),
        terms: [],
        modelId: MODEL.modelKey,
        limit: 10,
      };
      const rows = await tx.unsafe(
        `EXPLAIN ${buildCandidateSql({ vector: mode, fts: false })}`,
        candidateParams(app, ps, q, mode),
      );
      return rows
        .map((r: Record<string, string>) => r["QUERY PLAN"])
        .join("\n");
    });
  }

  it("should scan exactly below the threshold and use HNSW above it", async () => {
    const s = storage();
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    for (let i = 0; i < 40; i++) {
      await s.createObservation(ps, input({ title: `row ${i}` }));
    }
    await embedAll(tenant, (id) => axisVector(id % 384));
    const exact = await explain(ps, "exact");
    expect(exact).not.toContain("observation_vectors_hnsw");
    const hnsw = await explain(ps, "hnsw");
    expect(hnsw).toContain("observation_vectors_hnsw");
    // The routed search itself works on the HNSW path (40 rows > 5).
    const c = await s.searchCandidates(ps, {
      queryVector: axisVector(3),
      terms: [],
      modelId: MODEL.modelKey,
      limit: 10,
    });
    expect(c.vector.length).toBeGreaterThan(0);
  });

  /**
   * Axis 3 plus deterministic noise over all 384 dims (`spread` = its norm):
   * near-identical vectors along one curve build a badly connected HNSW graph
   * (an unfiltered LIMIT 400 scan reached 33 of 320 rows), unlike real
   * embeddings.
   */
  function noisy(id: number, spread: number): Float32Array {
    let x = (id * 2654435761) >>> 0;
    const noise = new Float32Array(384).map(() => {
      x = (x * 1103515245 + 12345) >>> 0;
      return x / 2 ** 32 - 0.5;
    });
    const n = Math.hypot(...noise);
    const v = noise.map((y) => (y / n) * spread);
    v[3]! += 1;
    const m = Math.hypot(...v);
    return v.map((y) => y / m);
  }

  /**
   * `near` rows (closest to the query, rejected by the filter under test)
   * crowd out `far` rows (the matches) on the HNSW route: 300 near chunks
   * ≫ limit × HNSW_CHUNK_FACTOR (40).
   */
  async function crowded(
    s: ReturnType<typeof storage>,
    near: Partial<Parameters<typeof input>[0]>,
    far: Partial<Parameters<typeof input>[0]>,
    nearCount = 300,
  ): Promise<{ ps: ProjectScope; farIds: number[]; nearIds: number[] }> {
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    const nearIds: number[] = [];
    const farIds: number[] = [];
    for (let i = 0; i < nearCount; i++) {
      const r = await s.createObservation(
        ps,
        input({ title: `near ${i}`, ...near }),
      );
      if (r.status !== "created") throw new Error("unexpected");
      nearIds.push(r.observation.id);
    }
    for (let i = 0; i < 20; i++) {
      const r = await s.createObservation(
        ps,
        input({ title: `far ${i}`, ...far }),
      );
      if (r.status !== "created") throw new Error("unexpected");
      farIds.push(r.observation.id);
    }
    const nearSet = new Set(nearIds);
    await embedAll(tenant, (id) => noisy(id, nearSet.has(id) ? 0.1 : 0.6));
    return { ps, farIds, nearIds };
  }

  const vq = (over: Record<string, unknown> = {}) => ({
    queryVector: axisVector(3),
    terms: [] as string[],
    modelId: MODEL.modelKey,
    limit: 10,
    ...over,
  });

  it("should fill the HNSW vector list with rows matching a type filter", async () => {
    const s = storage();
    const { ps, farIds } = await crowded(
      s,
      { type: "decision" },
      { type: "pattern" },
    );
    const q = vq({ types: ["pattern"] });
    const exact = await s.searchCandidates(ps, { ...q, forcePlan: "exact" });
    const hnsw = await s.searchCandidates(ps, { ...q, forcePlan: "hnsw" });
    expect(hnsw.plan).toBe("hnsw");
    expect(hnsw.vector).toHaveLength(10);
    // Filled by the inner filter, not by the exact fallback.
    expect(hnsw.vectorFallback).toBeUndefined();
    expect(hnsw.vector.map((c) => c.id)).toEqual(exact.vector.map((c) => c.id));
    for (const c of hnsw.vector) expect(farIds).toContain(c.id);
  }, 120_000);

  it("should fill the HNSW vector list with rows matching an author filter", async () => {
    const s = storage();
    const tenant = freshTenant();
    const alice = await setupProject(s, tenant, "alice");
    const bob = as(alice, "bob");
    const bobIds = new Set<number>();
    for (let i = 0; i < 300; i++)
      await s.createObservation(alice, input({ title: `a ${i}` }));
    for (let i = 0; i < 20; i++) {
      const r = await s.createObservation(bob, input({ title: `b ${i}` }));
      if (r.status === "created") bobIds.add(r.observation.id);
    }
    await embedAll(tenant, (id) => noisy(id, bobIds.has(id) ? 0.6 : 0.1));
    const hnsw = await s.searchCandidates(
      alice,
      vq({ author: "bob", forcePlan: "hnsw" }),
    );
    const exact = await s.searchCandidates(
      alice,
      vq({ author: "bob", forcePlan: "exact" }),
    );
    expect(hnsw.vector).toHaveLength(10);
    expect(hnsw.vectorFallback).toBeUndefined();
    expect(hnsw.vector.map((c) => c.id)).toEqual(exact.vector.map((c) => c.id));
    for (const c of hnsw.vector) expect(bobIds.has(c.id)).toBe(true);
  }, 120_000);

  it("should skip invalidated near rows without any filter on the HNSW route", async () => {
    const s = storage();
    const { ps, farIds, nearIds } = await crowded(s, {}, {});
    for (const id of nearIds)
      await s.updateObservation(ps, id, { invalidatedAt: 1 });
    const hnsw = await s.searchCandidates(ps, vq({ forcePlan: "hnsw" }));
    expect(hnsw.vector).toHaveLength(10);
    for (const c of hnsw.vector) expect(farIds).toContain(c.id);
  }, 120_000);

  it("should fill the list through the HNSW index, and fall back when the scan is exhausted", async () => {
    const s = storage();
    const { ps, farIds } = await crowded(
      s,
      { type: "decision" },
      { type: "pattern" },
    );
    const q = vq({ types: ["pattern"] });
    // At test scale the planner prefers a sort; forbidding it forces the
    // ordered HNSW index scan the large-project route uses.
    const run = (maxScanTuples?: number) =>
      withScope(app, ps, async (tx) => {
        await tx.unsafe(`SET LOCAL enable_sort = off`);
        await hnswSettings(tx, 10, maxScanTuples);
        const text = buildCandidateSql({ vector: "hnsw", fts: false });
        const params = candidateParams(app, ps, q, "hnsw");
        const plan = (await tx.unsafe(`EXPLAIN ${text}`, params))
          .map((r: Record<string, string>) => r["QUERY PLAN"])
          .join("\n");
        const rows = (await tx.unsafe(text, params)) as SearchRow[];
        const half = await vectorHalf(tx, app, ps, q, "hnsw", rows);
        return { plan, direct: vectorList(rows).length, half };
      });
    const iterative = await run();
    expect(iterative.plan).toContain("observation_vectors_hnsw");
    expect(iterative.direct).toBe(10);
    expect(iterative.half.vectorFallback).toBeUndefined();
    // 20 scanned tuples cannot get past the 300 nearer `decision` rows.
    const exhausted = await run(20);
    expect(exhausted.direct).toBeLessThan(10);
    expect(exhausted.half.vectorFallback).toBe(true);
    expect(exhausted.half.vector).toHaveLength(10);
    for (const c of exhausted.half.vector) expect(farIds).toContain(c.id);
  }, 120_000);

  it("should keep unfiltered HNSW results and the index plan unchanged", async () => {
    const s = storage();
    const { ps } = await crowded(s, {}, {}, 60);
    const q = vq({ forcePlan: "hnsw" as const });
    const exact = await s.searchCandidates(ps, { ...q, forcePlan: "exact" });
    const hnsw = await s.searchCandidates(ps, q);
    expect(hnsw.vector.map((c) => c.id)).toEqual(exact.vector.map((c) => c.id));
    expect(hnsw.vectorFallback).toBeUndefined();
    expect(await explain(ps, "hnsw")).toContain("observation_vectors_hnsw");
  }, 120_000);
});

function fakeEmbedderFor(v: Float32Array) {
  return {
    id: "fake",
    dim: 384,
    dtype: "fp32" as const,
    modelKey: MODEL.modelKey,
    embedQueries: async (t: readonly string[]) => t.map(() => v),
    embedDocuments: async (t: readonly string[]) => t.map(() => [v]),
    warmup: async () => ({ loadMs: 0 }),
    close: async () => {},
  };
}
