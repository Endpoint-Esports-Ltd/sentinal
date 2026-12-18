/**
 * Opt-in (`SENTINAL_TEST_PG_URL`): the recall canary on Postgres — 2,000
 * rows with seeded random 384-dim vectors (the hard case for HNSW),
 * `exactMaxRows: 0` so the routed plan is HNSW, `ef_search` 150.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import type { Embedder } from "../../retrieval/index.js";
import { runRecallCanary } from "./canary.js";
import { createServerMetrics } from "./metrics.js";
import { freshTenant, input, setupProject } from "./storage/contract.js";
import { MODEL } from "./storage/contract-search.js";
import { runMigrations } from "./storage/pg/migrate.js";
import { createPgStorage } from "./storage/pg/storage.js";
import { embedQueueScope, jobScope } from "./storage/types.js";
import { pgTestEnv, type PgTestEnv } from "./testing/pg-harness.js";

const env = pgTestEnv();
const skip = "skip" in env;
const ROWS = 2000;

/** Seeded (by text) random unit vector: mulberry32 + Box–Muller. */
function seededVector(text: string): Float32Array {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h = Math.imul(h ^ text.charCodeAt(i), 16777619);
  }
  let s = h >>> 0;
  const rnd = () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const v = new Float32Array(MODEL.dim);
  for (let i = 0; i < v.length; i++) {
    v[i] =
      Math.sqrt(-2 * Math.log(rnd() || 1e-9)) * Math.cos(2 * Math.PI * rnd());
  }
  const n = Math.hypot(...v);
  return v.map((x) => x / n);
}

const embedder: Embedder = {
  id: "seeded",
  dim: MODEL.dim,
  dtype: "fp32",
  modelKey: MODEL.modelKey,
  async embedQueries(texts) {
    // A query near (not at) its row: the canary measures neighbourhoods.
    return texts.map((t) => {
      const q = seededVector(t);
      const noise = seededVector(`noise:${t}`);
      const v = q.map((x, i) => x + 0.5 * noise[i]!);
      const n = Math.hypot(...v);
      return v.map((x) => x / n);
    });
  },
  async embedDocuments(texts) {
    return texts.map((t) => [seededVector(t)]);
  },
  async warmup() {
    return { loadMs: 0 };
  },
  async close() {},
};

describe.skipIf(skip)("recall canary on Postgres", () => {
  let pg: PgTestEnv;
  let app: SQL;
  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 8 });
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  it("should report recall@10 >= 0.95 for HNSW vs exact with ef_search 150", async () => {
    const storage = createPgStorage(app, { exactMaxRows: 0, efSearch: 150 });
    const tenant = freshTenant();
    const ps = await setupProject(storage, tenant, "admin");
    const titles = new Map<number, string>();
    for (let start = 0; start < ROWS; start += 50) {
      await Promise.all(
        Array.from({ length: 50 }, async (_, j) => {
          const title = `canary row ${start + j}`;
          const r = await storage.createObservation(
            ps,
            input({ title, content: "seeded", visibility: "team" }),
          );
          if (r.status !== "created") throw new Error(r.status);
          titles.set(r.observation.id, title);
        }),
      );
    }
    for (;;) {
      const jobs = (
        await storage.claimEmbedJobs(embedQueueScope(), 500)
      ).filter((j) => j.tenantId === tenant);
      if (jobs.length === 0) break;
      for (const j of jobs) {
        const [vecs] = await embedder.embedDocuments([
          titles.get(j.observationId)!,
        ]);
        await storage.storeVectors(jobScope(j), j.observationId, vecs!, MODEL);
      }
    }
    const metrics = createServerMetrics();
    const r = await runRecallCanary({ storage, embedder, ps, metrics });
    console.log(`canary: recall@10 ${r.recallAt10} over ${r.queries} queries`);
    expect(r.queries).toBe(20);
    expect(r.plan).toBe("hnsw");
    expect(r.recallAt10).toBeGreaterThanOrEqual(0.95);
    expect(r.pass).toBe(true);
    expect(metrics.registry.render()).toContain(
      "sentinal_recall_canary_pass 1",
    );

    // The forced plans are honoured and reported.
    const q = (await embedder.embedQueries(["canary row 7"]))[0]!;
    const base = {
      queryVector: q,
      terms: [],
      modelId: MODEL.modelKey,
      limit: 10,
    };
    const exact = await storage.searchCandidates(ps, {
      ...base,
      forcePlan: "exact",
    });
    const hnsw = await storage.searchCandidates(ps, {
      ...base,
      forcePlan: "hnsw",
    });
    expect(exact.plan).toBe("exact");
    expect(hnsw.plan).toBe("hnsw");
    expect(exact.vector).toHaveLength(10);
  }, 180_000);
});
