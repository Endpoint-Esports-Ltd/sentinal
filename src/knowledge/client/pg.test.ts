/**
 * The client cycle against Phase 2's Postgres storage (Phase 5, Task 10).
 * Opt-in: skipped without `SENTINAL_TEST_PG_URL` (a superuser URL; the
 * harness creates and drops a scratch database).
 */
import { describe, it, expect } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { SQL } from "bun";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import { makeApp, PID_A } from "../server/testing/app-fixture.js";
import { pgTestEnv } from "../server/testing/pg-harness.js";
import { runMigrations } from "../server/storage/pg/migrate.js";
import { createPgStorage } from "../server/storage/pg/storage.js";
import { createKnowledgeClient } from "./index.js";

const env = pgTestEnv();

const pid = {
  id: PID_A,
  source: "origin",
  displayName: "github.com/example-org/shared",
  portable: true,
  forkAmbiguous: false,
  idFile: "absent",
  warnings: [],
} as PortableProjectId;

describe.skipIf("skip" in env)("knowledge client against Postgres", () => {
  it("should write, queue during an outage and flush", async () => {
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    const sql = new SQL({ url: pg.appUrl, max: 4 });
    const tmp = realpathSync(makeTmpDir());
    const store = new MemoryStore(":memory:");
    let srv: ReturnType<typeof Bun.serve> | null = null;
    try {
      const { app } = await makeApp({
        storageOverride: createPgStorage(sql, {
          exactMaxRows: 30_000,
          efSearch: 100,
        }),
      });
      const serve = (port = 0) =>
        Bun.serve({ port, hostname: "127.0.0.1", fetch: (r) => app.fetch(r) });
      srv = serve();
      const port = srv.port;
      const client = createKnowledgeClient({
        store,
        service: new MemoryService(store),
        env: {
          SENTINAL_HOME: tmp,
          SENTINAL_KNOWLEDGE_URL: `http://127.0.0.1:${port}`,
          SENTINAL_KNOWLEDGE_TOKEN: "alice",
        },
        homedir: () => tmp,
        portableId: () => pid,
        launchProject: null,
      });
      const route = (await client.routeFor("/repo"))!;
      const input = (title: string) => ({
        sessionId: "s",
        projectPath: "/repo",
        timestamp: Date.now(),
        type: "decision" as const,
        title,
        content: `${title} details`,
        filePaths: [],
        tags: [],
        metadata: {},
      });
      const w = await client.addObservation(route, input("pg decision"));
      expect(w.remoteId).not.toBeNull();
      srv.stop(true);
      await client.addObservation(route, input("pg offline"));
      srv = serve(port);
      expect(await client.flushAll(5000)).toMatchObject({
        sent: 1,
        remaining: 0,
      });
      const [got] = await client.get([w.id]);
      expect(got).toMatchObject({ title: "pg decision", author: "alice" });
    } finally {
      srv?.stop(true);
      store.close();
      await sql.close();
      await pg.dispose();
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
