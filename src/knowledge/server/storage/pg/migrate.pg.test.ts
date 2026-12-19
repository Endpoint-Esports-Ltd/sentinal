/**
 * Opt-in Postgres tests (SENTINAL_TEST_PG_URL = a superuser URL): migrations
 * under the advisory lock, FORCE RLS proofs and the app-role check.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { pgTestEnv, type PgTestEnv } from "../../testing/pg-harness.js";
import {
  LATEST_VERSION,
  RLS_TABLES,
  checkAppRole,
  migrationStatus,
  runMigrations,
} from "./migrate.js";

const env = pgTestEnv();

describe.skipIf("skip" in env)("knowledge-server migrations (Postgres)", () => {
  let pg: PgTestEnv;
  let owner: SQL;
  let app: SQL;
  let su: SQL;

  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    owner = new SQL({ url: pg.ownerUrl, max: 2 });
    app = new SQL({ url: pg.appUrl, max: 2 });
    su = new SQL({ url: pg.superUrl, max: 1 });
    // Two concurrent runners: the advisory lock serializes them.
    const other = new SQL({ url: pg.ownerUrl, max: 1 });
    const [a, b] = await Promise.all([
      runMigrations(owner, { appRole: pg.appRole }),
      runMigrations(other, { appRole: pg.appRole }),
    ]);
    await other.close();
    expect([...a.applied, ...b.applied]).toEqual(
      Array.from({ length: LATEST_VERSION }, (_, i) => i + 1),
    );
  }, 60_000);

  afterAll(async () => {
    await Promise.allSettled([owner?.close(), app?.close(), su?.close()]);
    await pg?.dispose();
  }, 60_000);

  it("should record every version exactly once and report it to the app role", async () => {
    const rows =
      await owner`SELECT version FROM schema_migrations ORDER BY version`;
    expect(rows.map((r: { version: number }) => Number(r.version))).toEqual(
      Array.from({ length: LATEST_VERSION }, (_, i) => i + 1),
    );
    expect(await migrationStatus(app)).toEqual({
      applied: LATEST_VERSION,
      latest: LATEST_VERSION,
      upToDate: true,
    });
    expect(
      (await runMigrations(owner, { appRole: pg.appRole })).applied,
    ).toEqual([]);
  });

  it("should return 0 rows from every RLS table when the tenant is unset (app role)", async () => {
    for (const t of RLS_TABLES) {
      const [r] = await app.unsafe(`SELECT count(*)::int AS n FROM ${t}`);
      expect({ t, n: r.n }).toEqual({ t, n: 0 });
    }
  });

  it("should close the owner bypass (non-superuser owner, FORCE RLS)", async () => {
    for (const t of RLS_TABLES) {
      const [r] = await owner.unsafe(`SELECT count(*)::int AS n FROM ${t}`);
      expect({ t, n: r.n }).toEqual({ t, n: 0 });
    }
    // The seed exists: the superuser (which bypasses RLS) sees it.
    const [seed] =
      await su`SELECT count(*)::int AS n FROM namespaces WHERE tenant_id = 'default' AND name = 'default'`;
    expect(seed.n).toBe(1);
  });

  it("should reject a cross-tenant insert", async () => {
    await expect(
      app.begin(async (tx) => {
        await tx`SELECT set_config('sentinal.tenant', 't1', true)`;
        await tx`INSERT INTO tenants (id) VALUES ('t2')`;
      }),
    ).rejects.toThrow(/row-level security/);
  });

  describe("observations visibility and the embed exception", () => {
    const pid = "pid1_" + "b".repeat(64);
    async function asApp<T>(
      settings: Record<string, string>,
      fn: (tx: SQL) => Promise<T>,
    ): Promise<T> {
      return app.begin(async (tx) => {
        for (const [k, v] of Object.entries(settings)) {
          await tx`SELECT set_config(${k}, ${v}, true)`;
        }
        return fn(tx as unknown as SQL);
      }) as Promise<T>;
    }

    beforeAll(async () => {
      await asApp(
        { "sentinal.tenant": "t1", "sentinal.subject": "alice" },
        async (tx) => {
          await tx`INSERT INTO tenants (id) VALUES ('t1')`;
          await tx`INSERT INTO projects (tenant_id, project_id) VALUES ('t1', ${pid})`;
          await tx`INSERT INTO observations (tenant_id, project_id, uid, session_id, type, title, content, author, visibility, created_at)
            VALUES ('t1', ${pid}, '0193f1c2-7b3a-7c4d-8e5f-000000000001', 's', 'fix', 'secret', 'private body', 'alice', 'private', now()),
                   ('t1', ${pid}, '0193f1c2-7b3a-7c4d-8e5f-000000000002', 's', 'decision', 'shared', 'team body', 'alice', 'team', now())`;
        },
      );
    });

    const count = (settings: Record<string, string>) =>
      asApp(settings, async (tx) => {
        const [r] = await tx`SELECT count(*)::int AS n FROM observations`;
        return r.n as number;
      });

    it("should show a private row only to its author", async () => {
      expect(
        await count({ "sentinal.tenant": "t1", "sentinal.subject": "alice" }),
      ).toBe(2);
      expect(
        await count({ "sentinal.tenant": "t1", "sentinal.subject": "bob" }),
      ).toBe(1);
      expect(await count({ "sentinal.tenant": "t1" })).toBe(1);
    });

    it("should let role=embed read private rows of the set tenant only", async () => {
      expect(
        await count({ "sentinal.tenant": "t1", "sentinal.role": "embed" }),
      ).toBe(2);
      expect(
        await count({ "sentinal.tenant": "t2", "sentinal.role": "embed" }),
      ).toBe(0);
      expect(await count({ "sentinal.role": "embed" })).toBe(0);
    });

    it("should never let role=embed update or delete another author's private row", async () => {
      const n = await asApp(
        { "sentinal.tenant": "t1", "sentinal.role": "embed" },
        async (tx) => {
          const u =
            await tx`UPDATE observations SET title = 'x' WHERE visibility = 'private' RETURNING id`;
          const d =
            await tx`DELETE FROM observations WHERE visibility = 'private' RETURNING id`;
          return u.length + d.length;
        },
      );
      expect(n).toBe(0);
    });

    it("should reject an insert whose author is not the subject", async () => {
      await expect(
        asApp(
          { "sentinal.tenant": "t1", "sentinal.subject": "bob" },
          (tx) =>
            tx`INSERT INTO observations (tenant_id, project_id, uid, session_id, type, title, content, author, visibility, created_at)
            VALUES ('t1', ${pid}, '0193f1c2-7b3a-7c4d-8e5f-000000000003', 's', 'fix', 't', 'c', 'alice', 'team', now())`,
        ),
      ).rejects.toThrow(/row-level security/);
    });
  });

  describe("checkAppRole", () => {
    it("should accept the non-owner app role", async () => {
      expect(await checkAppRole(app)).toEqual({ ok: true, reasons: [] });
    });

    it("should refuse a superuser", async () => {
      const r = await checkAppRole(su);
      expect(r.ok).toBe(false);
      expect(r.reasons.join(" ")).toMatch(/superuser/);
    });

    it("should refuse a role that is a member of the table owner", async () => {
      await su.unsafe(`GRANT ${pg.ownerRole} TO ${pg.appRole}`);
      try {
        const fresh = new SQL({ url: pg.appUrl, max: 1 });
        const r = await checkAppRole(fresh);
        await fresh.close();
        expect(r.ok).toBe(false);
        expect(r.reasons.join(" ")).toMatch(/owner/);
      } finally {
        await su.unsafe(`REVOKE ${pg.ownerRole} FROM ${pg.appRole}`);
      }
    });
  });
});
