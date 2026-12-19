/**
 * Opt-in: embed-job claiming under concurrency, and the embed RLS exception
 * (approval condition 1) — it relaxes private visibility only.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import { freshTenant, input, setupProject } from "../contract.js";
import { embedQueueScope } from "../types.js";
import { runMigrations } from "./migrate.js";
import { createPgStorage } from "./storage.js";

const env = pgTestEnv();
const skip = "skip" in env;

describe.skipIf(skip)("Postgres embed jobs", () => {
  let pg: PgTestEnv;
  let app: SQL;
  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 6 });
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  it("should hand out disjoint job sets to concurrent claimers", async () => {
    const s = createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 });
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    for (let i = 0; i < 40; i++) {
      await s.createObservation(
        ps,
        input({ title: `job ${i}`, visibility: i % 2 ? "private" : "team" }),
      );
    }
    const [a, b] = await Promise.all([
      s.claimEmbedJobs(embedQueueScope(), 32),
      s.claimEmbedJobs(embedQueueScope(), 32),
    ]);
    const ids = [...a, ...b].map((j) => j.observationId);
    expect(ids.length).toBe(40);
    expect(new Set(ids).size).toBe(40);
  });

  async function countAs(settings: Record<string, string>): Promise<number> {
    return app.begin(async (tx) => {
      for (const [k, v] of Object.entries(settings)) {
        await tx`SELECT set_config(${k}, ${v}, true)`;
      }
      const [r] = await tx`SELECT count(*)::int AS n FROM observations`;
      return r.n as number;
    });
  }

  it("should relax only private visibility for role=embed", async () => {
    const s = createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 });
    const tenant = freshTenant();
    const ps = await setupProject(s, tenant, "alice");
    await s.createObservation(ps, input({ visibility: "private" }));
    await s.createObservation(ps, input({ visibility: "team" }));
    const embed = { "sentinal.role": "embed", "sentinal.subject": "__embed__" };
    expect(await countAs({ ...embed, "sentinal.tenant": tenant })).toBe(2);
    expect(await countAs({ ...embed, "sentinal.tenant": freshTenant() })).toBe(
      0,
    );
    expect(await countAs(embed)).toBe(0);
    // Without the role, another subject sees the team row only.
    expect(
      await countAs({ "sentinal.tenant": tenant, "sentinal.subject": "bob" }),
    ).toBe(1);
    // The role never permits updating someone's private row.
    const updated = await app.begin(async (tx) => {
      await tx`SELECT set_config('sentinal.tenant', ${tenant}, true), set_config('sentinal.subject', '__embed__', true), set_config('sentinal.role', 'embed', true)`;
      return tx`UPDATE observations SET title = 'x' WHERE visibility = 'private' RETURNING id`;
    });
    expect(updated.length).toBe(0);
  });
});
