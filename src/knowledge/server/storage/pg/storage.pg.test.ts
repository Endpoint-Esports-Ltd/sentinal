/**
 * Opt-in: the storage contract against Postgres (app role, FORCE RLS), plus
 * RLS checks on the derived tables and the `pgArray` helper.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import { statsDrift } from "../../testing/pg-stats.js";
import {
  runStorageContract,
  setupProject,
  freshTenant,
  input,
  as,
} from "../contract.js";
import { runAdminContract } from "../contract-admin.js";
import { runSpecsContract } from "../contract-specs.js";
import { runTeamContract } from "../contract-team.js";
import { MODEL, axisVector } from "../contract-search.js";
import { embedQueueScope, jobScope } from "../types.js";
import { runMigrations } from "./migrate.js";
import { createPgStorage } from "./storage.js";
import { pgArray } from "./tx.js";

const env = pgTestEnv();
const skip = "skip" in env;

let shared: { pg: PgTestEnv; app: SQL } | null = null;
async function sharedDb() {
  if (shared) return shared;
  const pg = await (env as Exclude<typeof env, { skip: string }>).create();
  const owner = new SQL({ url: pg.ownerUrl, max: 1 });
  await runMigrations(owner, { appRole: pg.appRole });
  await owner.close();
  shared = { pg, app: new SQL({ url: pg.appUrl, max: 4 }) };
  return shared;
}

if (!skip) {
  runStorageContract("postgres", async () => {
    const { app } = await sharedDb();
    return {
      storage: createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 }),
      dispose: async () => {},
    };
  });
  runTeamContract("postgres", async () => {
    const { app } = await sharedDb();
    return {
      storage: createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 }),
      dispose: async () => {},
    };
  });
  runSpecsContract("postgres", async () => {
    const { app } = await sharedDb();
    return {
      storage: createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 }),
      dispose: async () => {},
    };
  });
  runAdminContract("postgres", async () => {
    const { app } = await sharedDb();
    return {
      storage: createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 }),
      dispose: async () => {},
    };
  });
}

describe.skipIf(skip)("Postgres storage specifics", () => {
  let su: SQL;
  beforeAll(async () => {
    const { pg } = await sharedDb();
    su = new SQL({ url: pg.superUrl, max: 1 });
  }, 60_000);
  afterAll(async () => {
    await su?.close();
    if (shared) {
      await shared.app.close();
      await shared.pg.dispose();
      shared = null;
    }
  }, 60_000);

  it("should bind typed arrays through pgArray", async () => {
    const { app } = await sharedDb();
    const [r] =
      await app`SELECT ${pgArray(app, ["a", 'b"c'], "TEXT")} AS t, ${pgArray(app, [1, 2], "BIGINT")} AS n`;
    expect(r.t).toEqual(["a", 'b"c']);
    expect([...r.n].map(Number)).toEqual([1, 2]);
  });

  it("should hide vectors and entities of a private row from other subjects at the SQL level", async () => {
    const { app } = await sharedDb();
    const s = createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 });
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    const r = await s.createObservation(
      ps,
      input({ visibility: "private", filePaths: ["src/p.ts"] }),
    );
    if (r.status !== "created") throw new Error("unexpected");
    const jobs = (await s.claimEmbedJobs(embedQueueScope(), 1000)).filter(
      (j) => j.tenantId === tenant,
    );
    await s.storeVectors(
      jobScope(jobs[0]!),
      r.observation.id,
      [axisVector(3)],
      MODEL,
    );
    const count = (subject: string) =>
      app.begin(async (tx) => {
        await tx`SELECT set_config('sentinal.tenant', ${tenant}, true), set_config('sentinal.subject', ${subject}, true)`;
        const [v] =
          await tx`SELECT count(*)::int AS n FROM observation_vectors`;
        const [e] =
          await tx`SELECT count(*)::int AS n FROM observation_entities`;
        return v.n + e.n;
      });
    expect(await count("alice")).toBeGreaterThan(1);
    expect(await count("bob")).toBe(0);
    // Visibility promotion updates the denormalized copies.
    await s.updateObservation(ps, r.observation.id, { visibility: "team" });
    expect(await count("bob")).toBeGreaterThan(1);
    const hits = await s.entityHits(as(ps, "bob"), ["file:src/p.ts"], 10);
    expect(hits.map((h) => h.id)).toEqual([r.observation.id]);
  });

  it("should store the composed text and identifier tokens for FTS", async () => {
    const { app } = await sharedDb();
    const s = createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 });
    const ps = await setupProject(s, freshTenant(), "alice");
    const r = await s.createObservation(
      ps,
      input({ title: "readSidecarPort fails", content: "see log" }),
    );
    if (r.status !== "created") throw new Error("unexpected");
    const c = await s.searchCandidates(ps, {
      queryVector: null,
      terms: ["sidecar"],
      modelId: MODEL.modelKey,
      limit: 10,
    });
    expect(c.fts.map((x) => x.id)).toEqual([r.observation.id]);
  });

  // Last on purpose: every contract above (create, update, delete, purge,
  // maintain, promote, aliases, team dedupe, specs) has written to this
  // database, so a write path the V3 triggers miss shows up as drift here.
  it("should keep the BM25 corpus statistics exact across every contract's writes", async () => {
    const [n] = await su`SELECT count(*)::int AS n FROM observations`;
    expect(n.n).toBeGreaterThan(0);
    expect(await statsDrift(su)).toEqual([]);
  });
});
