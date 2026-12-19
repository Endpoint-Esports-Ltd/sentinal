/**
 * Opt-in Postgres tests for migration V2 (Phase 4): upgrade from V1,
 * tenant-qualified keys, FORCE RLS on every new table, app-role grants,
 * the append-only audit log, and the purge exception (private rows of the
 * tenant only, observations only; vectors/entities follow by FK cascade).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { newUuidV7 } from "../../../protocol/index.js";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import { LATEST_VERSION, RLS_TABLES, runMigrations } from "./migrate.js";
import { MIGRATIONS } from "./schema.js";
import { V2_TABLES } from "./schema-v2.js";

const env = pgTestEnv();
const PID = "pid1_" + "a".repeat(64);
const PID2 = "pid1_" + "b".repeat(64);

describe.skipIf("skip" in env)("migration V2 (Postgres)", () => {
  let pg: PgTestEnv;
  let owner: SQL;
  let app: SQL;

  /** Run `fn` as the app role with tenant/subject (and optional role) set. */
  async function as<T>(
    tenant: string,
    subject: string,
    fn: (tx: SQL) => Promise<T>,
    role?: string,
  ): Promise<T> {
    return app.begin(async (tx) => {
      await tx`SELECT set_config('sentinal.tenant', ${tenant}, true), set_config('sentinal.subject', ${subject}, true)`;
      if (role) await tx`SELECT set_config('sentinal.role', ${role}, true)`;
      return fn(tx as unknown as SQL);
    }) as Promise<T>;
  }

  async function seedTenant(t: string): Promise<void> {
    await as(t, "alice", async (tx) => {
      await tx`INSERT INTO tenants (id) VALUES (${t}) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO namespaces (tenant_id, name) VALUES (${t}, 'default') ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO projects (tenant_id, project_id) VALUES (${t}, ${PID}) ON CONFLICT DO NOTHING`;
      await tx`INSERT INTO projects (tenant_id, project_id) VALUES (${t}, ${PID2}) ON CONFLICT DO NOTHING`;
    });
  }

  async function insertObs(
    t: string,
    author: string,
    visibility: "team" | "private",
  ): Promise<number> {
    return as(t, author, async (tx) => {
      const [r] = await tx`INSERT INTO observations
        (tenant_id, project_id, uid, session_id, type, title, content, author, visibility, created_at)
        VALUES (${t}, ${PID}, ${newUuidV7()}::uuid, 's', 'decision', 'T', 'C', ${author}, ${visibility}, now())
        RETURNING id`;
      const id = Number(r.id);
      await tx`INSERT INTO observation_vectors
        (observation_id, model_id, chunk, tenant_id, project_id, author, visibility, dim, dtype, embedding)
        VALUES (${id}, 'm', 0, ${t}, ${PID}, ${author}, ${visibility}, 384, 'q8',
                ${`[${Array(384).fill(0.1).join(",")}]`}::halfvec)`;
      await tx`INSERT INTO observation_entities
        (observation_id, tenant_id, project_id, author, visibility, kind, key)
        VALUES (${id}, ${t}, ${PID}, ${author}, ${visibility}, 'file', 'file:a.ts')`;
      return id;
    });
  }

  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    owner = new SQL({ url: pg.ownerUrl, max: 2 });
    app = new SQL({ url: pg.appUrl, max: 4 });
    // Upgrade path: a database at V1 first, then the runner applies V2.
    await owner.begin(async (tx) => {
      await tx.unsafe(`CREATE TABLE schema_migrations (
        version integer PRIMARY KEY, name text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`);
      await tx.unsafe(MIGRATIONS[0]!.sql(pg.appRole));
      await tx`INSERT INTO schema_migrations (version, name) VALUES (1, 'observations-core')`;
    });
    const r = await runMigrations(owner, { appRole: pg.appRole });
    // Later migrations (V3+) apply in the same run.
    expect(r.applied[0]).toBe(2);
    expect(LATEST_VERSION).toBeGreaterThanOrEqual(2);
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([owner?.close(), app?.close()]);
    await pg?.dispose();
  }, 60_000);

  it("should list every V2 table as an RLS table", () => {
    for (const t of V2_TABLES) expect(RLS_TABLES).toContain(t);
  });

  it("should enable and force RLS on every V2 table", async () => {
    const rows = await owner`SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class WHERE relname = ANY(${owner.array([...V2_TABLES], "TEXT")})`;
    expect(rows).toHaveLength(V2_TABLES.length);
    for (const r of rows) {
      expect(r.relrowsecurity && r.relforcerowsecurity).toBe(true);
    }
  });

  it("should let the app role write and read every V2 table in its tenant only", async () => {
    await seedTenant("t1");
    await as("t1", "alice", async (tx) => {
      await tx`INSERT INTO namespace_rules (tenant_id, namespace, updated_by) VALUES ('t1', 'default', 'alice')`;
      await tx`INSERT INTO project_aliases (tenant_id, alias_id, canonical_id, created_by) VALUES ('t1', ${PID2}, ${PID}, 'alice')`;
      await tx`INSERT INTO audit_log (tenant_id, actor, action) VALUES ('t1', 'alice', 'test')`;
      await tx`INSERT INTO specs (tenant_id, project_id, slug, title, status) VALUES ('t1', ${PID}, 's1', 'T', 'PENDING')`;
      await tx`INSERT INTO spec_events (tenant_id, project_id, slug, uid, type, at) VALUES ('t1', ${PID}, 's1', ${newUuidV7()}::uuid, 'x', now())`;
      const [n] =
        await tx`INSERT INTO notifications (tenant_id, namespace, project_id, uid, type, title, author)
        VALUES ('t1', 'default', ${PID}, ${newUuidV7()}::uuid, 'info', 'hi', 'alice') RETURNING id`;
      await tx`INSERT INTO notification_reads (tenant_id, notification_id, subject) VALUES ('t1', ${n.id}, 'alice')`;
      await tx`UPDATE specs SET status = 'DONE' WHERE slug = 's1'`;
    });
    for (const t of V2_TABLES) {
      const seen = await as("t1", "alice", (tx) =>
        tx.unsafe(`SELECT count(*)::int AS n FROM ${t}`),
      );
      expect(seen[0].n).toBeGreaterThan(0);
      const other = await as("t-other", "alice", (tx) =>
        tx.unsafe(`SELECT count(*)::int AS n FROM ${t}`),
      );
      expect(other[0].n).toBe(0);
      const unset = await app.unsafe(`SELECT count(*)::int AS n FROM ${t}`);
      expect(unset[0].n).toBe(0);
    }
  });

  it("should refuse a cross-tenant insert", async () => {
    await seedTenant("t2");
    await expect(
      as("t2", "alice", (tx) =>
        tx.unsafe(
          `INSERT INTO audit_log (tenant_id, actor, action) VALUES ('t1', 'alice', 'x')`,
        ),
      ),
    ).rejects.toThrow(/row-level security/);
  });

  it("should key uids, slugs and aliases per tenant", async () => {
    await seedTenant("t3");
    await seedTenant("t4");
    const uid = newUuidV7();
    for (const t of ["t3", "t4"]) {
      await as(t, "alice", async (tx) => {
        await tx`INSERT INTO spec_events (tenant_id, project_id, slug, uid, type, at) VALUES (${t}, ${PID}, 's', ${uid}::uuid, 'x', now())`;
        await tx`INSERT INTO notifications (tenant_id, namespace, project_id, uid, type, title, author) VALUES (${t}, 'default', NULL, ${uid}::uuid, 'info', 'x', 'alice')`;
        await tx`INSERT INTO specs (tenant_id, project_id, slug, title, status) VALUES (${t}, ${PID}, 'same', 'T', 'P')`;
        await tx`INSERT INTO specs (tenant_id, project_id, slug, title, status) VALUES (${t}, ${PID2}, 'same', 'T', 'P')`;
        await tx`INSERT INTO project_aliases (tenant_id, alias_id, canonical_id, created_by) VALUES (${t}, ${PID2}, ${PID}, 'alice')`;
      });
    }
  });

  it("should keep audit_log append-only for the app role", async () => {
    await expect(
      as("t1", "alice", (tx) => tx.unsafe(`UPDATE audit_log SET actor = 'x'`)),
    ).rejects.toThrow(/permission denied/);
    await expect(
      as("t1", "alice", (tx) => tx.unsafe(`DELETE FROM audit_log`)),
    ).rejects.toThrow(/permission denied/);
  });

  it("should add an empty authors array to observations", async () => {
    await seedTenant("t5");
    const id = await insertObs("t5", "alice", "team");
    const [r] = await as(
      "t5",
      "alice",
      (tx) => tx`SELECT authors FROM observations WHERE id = ${id}`,
    );
    expect(r.authors).toEqual([]);
  });

  describe("purge exception", () => {
    it("should hide private rows from other subjects without the purge role", async () => {
      await seedTenant("p1");
      await insertObs("p1", "bob", "private");
      const [r] = await as(
        "p1",
        "admin",
        (tx) =>
          tx`SELECT count(*)::int AS n FROM observations WHERE visibility = 'private'`,
      );
      expect(r.n).toBe(0);
    });

    it("should delete another author's private rows and cascade vectors/entities", async () => {
      await seedTenant("p2");
      const priv = await insertObs("p2", "bob", "private");
      const team = await insertObs("p2", "bob", "team");
      // The purge statement shape (storage/pg/purge.ts): private rows only.
      // (Team rows are deletable by team members through the V1 policy,
      // independent of the purge role; the exception adds nothing for them.)
      const gone = await as(
        "p2",
        "admin",
        (tx) =>
          tx`DELETE FROM observations WHERE project_id = ${PID} AND visibility = 'private' RETURNING id`,
        "purge",
      );
      expect(gone.map((r: { id: string }) => Number(r.id))).toEqual([priv]);
      const left = await as("p2", "bob", async (tx) => [
        (
          await tx`SELECT count(*)::int AS n FROM observation_vectors WHERE observation_id = ${priv}`
        )[0].n,
        (
          await tx`SELECT count(*)::int AS n FROM observation_entities WHERE observation_id = ${priv}`
        )[0].n,
        (
          await tx`SELECT count(*)::int AS n FROM observations WHERE id = ${team}`
        )[0].n,
      ]);
      expect(left).toEqual([0, 0, 1]);
    });

    it("should scope the purge policies to private observations only", async () => {
      const rows =
        await owner`SELECT tablename, policyname, qual FROM pg_policies
        WHERE policyname LIKE '%purge%' ORDER BY policyname`;
      expect(rows.map((r: { policyname: string }) => r.policyname)).toEqual([
        "observations_purge_delete",
        "observations_purge_select",
      ]);
      for (const r of rows) {
        expect(r.tablename).toBe("observations");
        expect(r.qual).toContain("'private'");
        expect(r.qual).toContain("'purge'");
      }
    });

    it("should not reach another tenant's private rows", async () => {
      await seedTenant("p3");
      await seedTenant("p4");
      const id = await insertObs("p4", "bob", "private");
      const gone = await as(
        "p3",
        "admin",
        (tx) => tx`DELETE FROM observations WHERE id = ${id} RETURNING id`,
        "purge",
      );
      expect(gone).toHaveLength(0);
    });

    it("should not expose private vectors under the purge role", async () => {
      await seedTenant("p5");
      await insertObs("p5", "bob", "private");
      const [r] = await as(
        "p5",
        "admin",
        (tx) => tx`SELECT count(*)::int AS n FROM observation_vectors`,
        "purge",
      );
      expect(r.n).toBe(0);
    });
  });
});
