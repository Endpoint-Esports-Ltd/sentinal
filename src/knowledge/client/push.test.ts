/**
 * `knowledge push` backfill through the knowledge client (Phase 6, Task 11).
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import { PID_A } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import { clearHttpRegistry } from "./http.js";
import { createKnowledgeClient } from "./index.js";

let tmp = "";
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

async function setup() {
  tmp = realpathSync(makeTmpDir());
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const server = await fakeServer();
  const store = new MemoryStore(":memory:");
  stores.push(store);
  // Rows written BEFORE the project was ever routed (below any watermark).
  const ids = [
    store.insertObservation({
      sessionId: "s1",
      projectPath: repo,
      timestamp: Date.now(),
      type: "decision",
      title: "old decision",
      content: `see ${join(repo, "src/a.ts")} and ${join(tmp, "notes.txt")}`,
      filePaths: [join(repo, "src/a.ts")],
      tags: [],
      metadata: {},
    }),
    store.insertObservation({
      sessionId: "s1",
      projectPath: repo,
      timestamp: Date.now(),
      type: "error",
      title: "old error",
      content: "boom",
      filePaths: [],
      tags: [],
      metadata: { source: "auto-capture" },
    }),
  ];
  const client = createKnowledgeClient({
    store,
    service: new MemoryService(store),
    env: {
      SENTINAL_HOME: tmp,
      SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
      SENTINAL_KNOWLEDGE_TOKEN: "alice",
    },
    fetch: server.fetch,
    sleep: async () => {},
    portableId: () =>
      ({
        id: PID_A,
        source: "origin",
        displayName: "github.com/org/repo",
        portable: true,
        forkAmbiguous: false,
        idFile: "absent",
        warnings: [],
      }) as PortableProjectId,
    readFile: () => null,
    homedir: () => tmp,
    notify: () => {},
    launchProject: repo,
  });
  const route = (await client.routeFor(repo, repo))!;
  return { server, store, client, repo, route, ids };
}

const remoteIds = (store: MemoryStore) =>
  (
    store
      .getRawDb()
      .prepare("SELECT remote_id FROM observations WHERE remote_id IS NOT NULL")
      .all() as Array<{ remote_id: number }>
  ).length;

describe("backfill", () => {
  it("should push rows below the watermark, then nothing new on a second push", async () => {
    const { server, store, client, repo, route } = await setup();
    const op = client.operator()!;
    expect(op.backfill(repo, route)).toEqual({
      queued: 2,
      alreadyRemote: 0,
      alreadyQueued: 0,
      deadLettered: 0,
    });
    // A repeat before the drain finds both already queued.
    expect(op.backfill(repo, route).alreadyQueued).toBe(2);
    await client.flushAll(5000);
    expect(remoteIds(store)).toBe(2);
    const posts = server.calls.filter((c) => c.startsWith("POST")).length;
    expect(op.backfill(repo, route)).toEqual({
      queued: 0,
      alreadyRemote: 2,
      alreadyQueued: 0,
      deadLettered: 0,
    });
    await client.flushAll(2000);
    expect(server.calls.filter((c) => c.startsWith("POST")).length).toBe(posts);
  });

  it("should change nothing on a dry run", async () => {
    const { store, client, repo, route } = await setup();
    const db = store.getRawDb();
    const before = JSON.stringify(
      db.prepare("SELECT id, uid, remote_id FROM observations").all(),
    );
    expect(client.operator()!.backfill(repo, route, { dryRun: true })).toEqual({
      queued: 2,
      alreadyRemote: 0,
      alreadyQueued: 0,
      deadLettered: 0,
    });
    expect(client.pending()).toBe(0);
    expect(
      JSON.stringify(
        db.prepare("SELECT id, uid, remote_id FROM observations").all(),
      ),
    ).toBe(before);
  });

  it("should strip absolute home paths and keep auto-captured errors private", async () => {
    const { server, client, repo, route } = await setup();
    client.operator()!.backfill(repo, route);
    await client.flushAll(5000);
    const res = await server.call("POST", `/v1/projects/${PID_A}/search`, {
      as: "alice",
      body: { query: "old", limit: 10 },
    });
    const text = await res.text();
    expect(text).toContain("old decision");
    expect(text).not.toContain(tmp);
    const rows = (JSON.parse(text) as { results: any[] }).results;
    const err = rows.find((r) => r.title === "old error");
    expect(err?.visibility).toBe("private");
  });
});
