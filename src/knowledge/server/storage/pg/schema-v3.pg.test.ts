/**
 * Opt-in Postgres tests for migration V3 (search-pruning plan, Task 2):
 * `projects.tsv_len_sum` / `tsv_rows` — the corpus statistics BM25 reads
 * instead of scanning the project per query — backfilled on upgrade from V2
 * and kept exact by triggers. Read-path updates (`markUsed`) must never touch
 * `projects`. (`storage.pg.test.ts` checks the same invariant after every
 * storage contract, which covers the remaining write paths.)
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { newUuidV7 } from "../../../protocol/index.js";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import { statsDrift } from "../../testing/pg-stats.js";
import { input, setupProject } from "../contract.js";
import type { CreateResult, ProjectScope } from "../types.js";
import { LATEST_VERSION, runMigrations } from "./migrate.js";
import { MIGRATIONS } from "./schema.js";
import { createPgStorage } from "./storage.js";

const env = pgTestEnv();

async function created(p: Promise<CreateResult>): Promise<number> {
  const r = await p;
  if (r.status !== "created") throw new Error(`not created: ${r.status}`);
  return r.observation.id;
}
const PID = "pid1_" + "d".repeat(64);

describe.skipIf("skip" in env)("migration V3 (Postgres)", () => {
  let pg: PgTestEnv;
  let owner: SQL;
  let app: SQL;
  let su: SQL;

  async function as<T>(
    tenant: string,
    subject: string,
    fn: (tx: SQL) => Promise<T>,
  ): Promise<T> {
    return app.begin(async (tx) => {
      await tx`SELECT set_config('sentinal.tenant', ${tenant}, true), set_config('sentinal.subject', ${subject}, true)`;
      return fn(tx as unknown as SQL);
    }) as Promise<T>;
  }

  async function seedV2Rows(t: string): Promise<void> {
    await as(t, "alice", async (tx) => {
      await tx`INSERT INTO tenants (id) VALUES (${t}) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO projects (tenant_id, project_id) VALUES (${t}, ${PID}) ON CONFLICT DO NOTHING`;
      for (const [i, vis] of ["team", "private", "team"].entries()) {
        await tx`INSERT INTO observations
          (tenant_id, project_id, uid, session_id, type, title, content, author, visibility, created_at)
          VALUES (${t}, ${PID}, ${newUuidV7()}::uuid, 's', 'decision',
                  ${`title ${t} ${i}`}, ${"word ".repeat(i + 2) + t}, 'alice', ${vis}, now())`;
      }
    });
  }

  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    owner = new SQL({ url: pg.ownerUrl, max: 2 });
    app = new SQL({ url: pg.appUrl, max: 4 });
    su = new SQL({ url: pg.superUrl, max: 1 });
    // Upgrade path: a database at V2 holding rows of two tenants.
    await owner.begin(async (tx) => {
      await tx.unsafe(`CREATE TABLE schema_migrations (
        version integer PRIMARY KEY, name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`);
      for (const m of MIGRATIONS.filter((m) => m.version <= 2)) {
        await tx.unsafe(m.sql(pg.appRole));
        await tx`INSERT INTO schema_migrations (version, name) VALUES (${m.version}, ${m.name})`;
      }
    });
    await seedV2Rows("t1");
    await seedV2Rows("t2");
    const r = await runMigrations(owner, { appRole: pg.appRole });
    expect(r.applied).toEqual([3]);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([owner?.close(), app?.close(), su?.close()]);
    await pg?.dispose();
  }, 60_000);

  it("should be the latest migration", () => {
    expect(LATEST_VERSION).toBe(3);
  });

  it("should backfill exact statistics for every tenant, private rows included", async () => {
    expect(await statsDrift(su)).toEqual([]);
    const rows =
      await su`SELECT tsv_rows FROM projects WHERE project_id = ${PID} ORDER BY tenant_id`;
    expect(rows.map((r: { tsv_rows: unknown }) => Number(r.tsv_rows))).toEqual([
      3, 3,
    ]);
  });

  it("should keep RLS forced on projects and observations", async () => {
    const rows = await su`SELECT relname, relforcerowsecurity FROM pg_class
      WHERE relname IN ('projects', 'observations')`;
    expect(rows).toHaveLength(2);
    for (const r of rows) expect(r.relforcerowsecurity).toBe(true);
  });

  describe("triggers", () => {
    let ps: ProjectScope;
    const storage = () =>
      createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 });

    beforeAll(async () => {
      ps = await setupProject(storage(), "t3", "bob");
    });

    it("should count inserts, text updates and deletes", async () => {
      const s = storage();
      const a = await created(
        s.createObservation(ps, input({ title: "alpha" })),
      );
      const b = await created(
        s.createObservation(
          ps,
          input({
            title: "beta",
            content: "a b c d e f g",
            visibility: "private",
          }),
        ),
      );
      expect(await statsDrift(su)).toEqual([]);
      expect(
        await s.updateObservation(ps, a, {
          content: "much longer content with many more distinct lexemes here",
        }),
      ).toBe("ok");
      expect(await statsDrift(su)).toEqual([]);
      expect(await s.deleteObservation(ps, b)).toBe("ok");
      expect(await statsDrift(su)).toEqual([]);
      const [p] =
        await su`SELECT tsv_rows FROM projects WHERE tenant_id = 't3' AND project_id = ${ps.projectId}`;
      expect(Number(p.tsv_rows)).toBe(1);
    });

    it("should not take the projects row lock on markUsed", async () => {
      const s = storage();
      const id = await created(
        s.createObservation(ps, input({ title: "gamma" })),
      );
      let release!: () => void;
      const held = new Promise<void>((r) => (release = r));
      let locked!: () => void;
      const isLocked = new Promise<void>((r) => (locked = r));
      const holder = as("t3", "bob", async (tx) => {
        await tx`SELECT 1 FROM projects WHERE project_id = ${ps.projectId} FOR UPDATE`;
        locked();
        await held;
      });
      await isLocked;
      try {
        const read = s.getObservations(ps, [id], { markUsed: true });
        const timeout = new Promise<"blocked">((r) =>
          setTimeout(() => r("blocked"), 1_000),
        );
        expect(await Promise.race([read.then(() => "done"), timeout])).toBe(
          "done",
        );
      } finally {
        release();
        await holder;
      }
      expect(await statsDrift(su)).toEqual([]);
    });
  });
});
