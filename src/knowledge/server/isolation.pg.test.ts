/**
 * Opt-in (`SENTINAL_TEST_PG_URL`): the isolation suite on Postgres — the
 * same route × outsider table as isolation.test.ts, served by the app over
 * `createPgStorage` as the app role (RLS on), plus D11 private rows and the
 * private-only purge. One world per test (each gets a fresh database).
 */
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { runMigrations } from "./storage/pg/migrate.js";
import { createPgStorage } from "./storage/pg/storage.js";
import type { ServerStorage } from "./storage/server-types.js";
import { PID_A, body, makeApp } from "./testing/app-fixture.js";
import {
  OUTSIDERS,
  PID_X,
  ROUTES,
  SECRET,
  buildWorld,
  send,
} from "./testing/isolation-cases.js";
import { pgTestEnv, type PgTestEnv } from "./testing/pg-harness.js";

const env = pgTestEnv();

describe.skipIf("skip" in env)("isolation on Postgres (RLS)", () => {
  let pg: PgTestEnv;
  let app: SQL;
  let storage: ServerStorage;
  beforeEach(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 4 });
    storage = createPgStorage(app, { exactMaxRows: 30_000, efSearch: 100 });
  }, 60_000);
  afterEach(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  const world = async () => {
    const f = await makeApp({ wrapStorage: () => storage });
    return buildWorld(f, storage);
  };

  it("should answer every outsider on every project route like an unknown id", async () => {
    const f = await world();
    for (const route of ROUTES) {
      for (const o of OUTSIDERS) {
        if (route.assigns && o.who === "other-tenant") continue;
        const asked = await send(f, o.who, route.req(o.pid, f.secretId));
        const base = route.assigns
          ? await send(f, "hcd-admin", route.req(PID_X, f.secretId))
          : await send(f, o.who, route.req(PID_X, f.secretId));
        expect({ route: route.name, case: o.why, ...asked }).toEqual({
          route: route.name,
          case: o.why,
          ...base,
        });
        expect(asked.text).not.toContain(SECRET);
        expect(asked.text).not.toContain("secret plan");
      }
    }
  }, 120_000);

  it("should hide another author's private row from a team member and an admin, and purge private rows only", async () => {
    const f = await world();
    for (const who of ["bob", "admin"]) {
      const got = await body(
        await f.call(
          "GET",
          `/v1/projects/${PID_A}/observations?ids=${f.privateId},${f.teamId}`,
          { as: who },
        ),
      );
      expect(got.observations.map((o: { id: number }) => o.id)).toEqual([
        f.teamId,
      ]);
      const found = await f.call("POST", `/v1/projects/${PID_A}/search`, {
        as: who,
        body: { query: "alpha private note" },
      });
      expect(await found.text()).not.toContain("alpha private note");
    }
    expect(
      await body(
        await f.call("POST", `/v1/projects/${PID_A}/admin/purge-private`, {
          as: "admin",
          body: {},
        }),
      ),
    ).toEqual({ deleted: 1 });
    const mine = await body(
      await f.call(
        "GET",
        `/v1/projects/${PID_A}/observations?ids=${f.teamId},${f.privateId}`,
        { as: "alice" },
      ),
    );
    expect(mine.observations.map((o: { id: number }) => o.id)).toEqual([
      f.teamId,
    ]);
  }, 60_000);

  it("should never name the hidden namespace on namespace-scoped routes", async () => {
    const f = await world();
    for (const path of [
      "/v1/admin/namespaces",
      "/v1/admin/audit",
      "/v1/admin/aliases",
    ]) {
      const r = await send(f, "team-a-admin", { method: "GET", path });
      expect(r.text).not.toContain(SECRET);
    }
    const x = await send(f, "team-a-admin", {
      method: "GET",
      path: `/v1/admin/namespaces/${SECRET}/projects`,
    });
    const y = await send(f, "team-a-admin", {
      method: "GET",
      path: "/v1/admin/namespaces/nonexistent/projects",
    });
    expect(x.status).toBe(y.status);
    expect(x.text).not.toContain(SECRET);
  }, 60_000);
});
