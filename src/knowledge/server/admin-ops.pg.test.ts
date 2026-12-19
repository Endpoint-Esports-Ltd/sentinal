/**
 * Opt-in (`SENTINAL_TEST_PG_URL`): the operator commands against Postgres
 * as the app role (RLS on), with the CLI actor in the audit log.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { runAdminCommand, type AdminCommand } from "./admin-ops.js";
import { freshTenant } from "./storage/contract.js";
import { runMigrations } from "./storage/pg/migrate.js";
import { createPgStorage } from "./storage/pg/storage.js";
import { pgTestEnv, type PgTestEnv } from "./testing/pg-harness.js";

const env = pgTestEnv();
const PID = "pid1_" + "a".repeat(64);
const PID2 = "pid1_" + "b".repeat(64);

describe.skipIf("skip" in env)("admin commands on Postgres", () => {
  let pg: PgTestEnv;
  let app: SQL;
  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 2 });
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  it("should run a namespace/project/alias session and audit the cli actor", async () => {
    const storage = createPgStorage(app, {
      exactMaxRows: 30_000,
      efSearch: 100,
    });
    const scope = { tenantId: freshTenant(), subject: "cli:ops" };
    const lines: string[] = [];
    const run = (c: AdminCommand) =>
      runAdminCommand(
        { storage, scope, json: false, out: (l) => lines.push(l) },
        c,
      );
    expect(await run({ kind: "namespaces.create", name: "endpoint" })).toBe(0);
    expect(
      await run({
        kind: "namespaces.set-rules",
        name: "endpoint",
        rules: { origins: ["github.com/acme/*"] },
      }),
    ).toBe(0);
    expect(
      await run({
        kind: "projects.assign",
        projectId: PID,
        namespace: "default",
      }),
    ).toBe(0);
    expect(
      await run({
        kind: "projects.move",
        projectId: PID,
        namespace: "endpoint",
      }),
    ).toBe(0);
    expect(
      await run({ kind: "aliases.add", aliasId: PID2, canonicalId: PID }),
    ).toBe(0);
    expect(await run({ kind: "namespaces.delete", name: "endpoint" })).toBe(1);
    lines.length = 0;
    expect(await run({ kind: "projects.list", namespace: "endpoint" })).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith(`${PID}\tendpoint`)).toBe(true);
    const audit = await storage.listAudit(scope, {
      limit: 20,
      namespaces: "*",
    });
    const byCli = audit
      .filter((a) => a.actor === "cli:ops")
      .map((a) => a.action);
    for (const action of [
      "namespace.create",
      "project.assign",
      "project.move",
    ]) {
      expect(byCli).toContain(action);
    }
    expect(audit.every((a) => a.actor === "cli:ops")).toBe(true);
  }, 60_000);
});
