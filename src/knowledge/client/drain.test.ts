import { describe, it, expect, afterEach } from "bun:test";
import { MemoryStore } from "../../memory/store.js";
import { PID_A, obs as wire } from "../server/testing/app-fixture.js";
import { newUuidV7 } from "../protocol/index.js";
import { fakeServer } from "./fake-server.js";
import { KnowledgeHttp } from "./http.js";
import { OutboxStore } from "./outbox.js";
import {
  drainOutbox,
  ensureObservationUid,
  flushAll,
  sweepUnsynced,
  type DrainDeps,
} from "./drain.js";

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function mem() {
  const s = new MemoryStore(":memory:");
  stores.push(s);
  return s;
}

function addLocal(s: MemoryStore, title: string, project = "/repo") {
  return s.insertObservation({
    sessionId: "s",
    projectPath: project,
    timestamp: Date.now(),
    type: "decision",
    title,
    content: "c",
    filePaths: [],
    tags: [],
    metadata: {},
  }).id;
}

async function setup() {
  const server = await fakeServer();
  const s = mem();
  const outbox = new OutboxStore(s.getRawDb());
  const http = new KnowledgeHttp(
    { name: "team", url: "http://k.test" },
    () => "alice",
    { fetch: server.fetch, sleep: async () => {} },
  );
  const created: Array<{ uid: string | null; id: number }> = [];
  const unassigned: string[] = [];
  const remote = new Map<string, number>();
  const deps: DrainDeps = {
    outbox,
    http: (route) => (route === "team" ? http : null),
    remoteIdFor: (_r, uid) => remote.get(uid) ?? null,
    onCreated: (row, res) => {
      created.push({ uid: row.uid, id: res.id });
      if (row.uid) remote.set(row.uid, res.id);
    },
    onUnassigned: (_route, projectId) => unassigned.push(projectId),
  };
  return { server, s, outbox, http, deps, created, unassigned };
}

describe("drainOutbox", () => {
  it("should send queued creates, delete them and report the server id", async () => {
    const { http, outbox, deps, created } = await setup();
    const uid = newUuidV7();
    outbox.enqueueCreate({
      route: "team",
      projectId: PID_A,
      uid,
      payload: wire({ uid, title: "queued" }),
    });
    const r = await drainOutbox(deps);
    expect(r).toMatchObject({ sent: 1, remaining: 0 });
    expect(created[0]!.uid).toBe(uid);
    const stored = await http.getObservations(PID_A, [created[0]!.id]);
    expect(stored[0]!.title).toBe("queued");
  });

  it("should not duplicate a replayed uid on the server", async () => {
    const { outbox, deps, http } = await setup();
    const uid = newUuidV7();
    const payload = wire({ uid, title: "once" });
    await http.createObservation(PID_A, payload);
    outbox.enqueueCreate({ route: "team", projectId: PID_A, uid, payload });
    expect((await drainOutbox(deps)).sent).toBe(1);
    const found = await http.search(PID_A, { query: "once" });
    expect(found.results).toHaveLength(1);
  });

  it("should send a patch after its create once the remote id is known", async () => {
    const { outbox, deps, http, created } = await setup();
    const uid = newUuidV7();
    outbox.enqueueCreate({
      route: "team",
      projectId: PID_A,
      uid,
      payload: wire({ uid, title: "a" }),
    });
    outbox.enqueuePatch({
      route: "team",
      projectId: PID_A,
      uid,
      patch: { invalidatedAt: 5 },
    });
    expect((await drainOutbox(deps)).sent).toBe(2);
    const id = created[0]!.id;
    expect((await http.getObservations(PID_A, [id]))[0]!.invalidatedAt).toBe(5);
  });

  it("should keep rows and back off while the server is down", async () => {
    const { server, outbox, deps } = await setup();
    const uid = newUuidV7();
    outbox.enqueueCreate({
      route: "team",
      projectId: PID_A,
      uid,
      payload: wire({ uid }),
    });
    server.setDown(true);
    const r = await drainOutbox(deps);
    expect(r).toMatchObject({ sent: 0, remaining: 1 });
    expect(outbox.all()[0]!.attempts).toBe(1);
  });

  it("should park a refused row and keep counting it", async () => {
    const { outbox, deps } = await setup();
    outbox.enqueueCreate({
      route: "team",
      projectId: PID_A,
      uid: newUuidV7(),
      payload: { bogus: true },
    });
    const r = await drainOutbox(deps);
    expect(r).toMatchObject({ sent: 0, remaining: 1 });
    expect(outbox.parked()).toHaveLength(1);
  });

  it("should keep a write to an unassigned project and report it", async () => {
    const { outbox, deps, unassigned } = await setup();
    const fetch409: DrainDeps["http"] = () =>
      new KnowledgeHttp({ name: "team", url: "http://k.test" }, () => "x", {
        fetch: async (u) =>
          String(u).endsWith("/v1/meta")
            ? Response.json({
                serverVersion: "t",
                protocol: 1,
                embeddingModel: { id: "m", dim: 1, dtype: "q8", modelKey: "k" },
                capabilities: [],
              })
            : Response.json(
                { error: "PROJECT_UNASSIGNED", writableNamespaces: ["a", "b"] },
                { status: 409 },
              ),
      });
    const uid = newUuidV7();
    outbox.enqueueCreate({
      route: "team",
      projectId: PID_A,
      uid,
      payload: wire({ uid }),
    });
    const r = await drainOutbox({ ...deps, http: fetch409 });
    expect(r.remaining).toBe(1);
    expect(unassigned).toEqual([PID_A]);
    expect(outbox.parked()).toHaveLength(0);
  });

  it("should treat a 404 on delete as done", async () => {
    const { outbox, deps } = await setup();
    outbox.enqueueDelete({
      route: "team",
      projectId: PID_A,
      targetRemoteId: 999,
    });
    expect((await drainOutbox(deps)).remaining).toBe(0);
  });
});

describe("ensureObservationUid", () => {
  it("should assign once and return the stored uid to every caller", () => {
    const s = mem();
    const id = addLocal(s, "x");
    const db = s.getRawDb();
    const a = ensureObservationUid(db, id, () => "uid-a");
    const b = ensureObservationUid(db, id, () => "uid-b");
    expect(a).toBe("uid-a");
    expect(b).toBe("uid-a");
  });
});

describe("sweepUnsynced", () => {
  it("should enqueue only unsynced rows above the watermark", async () => {
    const { s, outbox } = await setup();
    const db = s.getRawDb();
    const old = addLocal(s, "before association");
    db.prepare(
      "INSERT INTO knowledge_sync_state (project_path, route, project_id, watermark_id, created_at) VALUES ('/repo', 'team', ?, ?, 0)",
    ).run(PID_A, old);
    const a = addLocal(s, "direct store write");
    const b = addLocal(s, "already sent");
    db.prepare("UPDATE observations SET remote_id = 5 WHERE id = ?").run(b);
    addLocal(s, "other project", "/elsewhere");
    const enqueued: number[] = [];
    const n = sweepUnsynced({
      db,
      outbox,
      payloadFor: (localId, uid) => {
        enqueued.push(localId);
        return { uid, title: "t" };
      },
    });
    expect(n).toBe(1);
    expect(enqueued).toEqual([a]);
    // Idempotent: a second sweep enqueues nothing more.
    expect(
      sweepUnsynced({ db, outbox, payloadFor: (_l, uid) => ({ uid }) }),
    ).toBe(0);
    expect(outbox.pendingCreates("team", PID_A)[0]!.localId).toBe(a);
  });
});

describe("flushAll", () => {
  it("should sweep, drain and report sent/remaining within the timeout", async () => {
    const { s, outbox, deps } = await setup();
    const db = s.getRawDb();
    db.prepare(
      "INSERT INTO knowledge_sync_state (project_path, route, project_id, watermark_id, created_at) VALUES ('/repo', 'team', ?, 0, 0)",
    ).run(PID_A);
    addLocal(s, "swept");
    const r = await flushAll({
      ...deps,
      db,
      payloadFor: (_l, uid) => wire({ uid, title: "swept" }),
      timeoutMs: 2000,
    });
    expect(r).toMatchObject({ sent: 1, remaining: 0 });
    expect(outbox.count()).toBe(0);
  });

  it("should stop at the deadline and report what remains", async () => {
    const { outbox, deps, server } = await setup();
    server.setDown(true);
    const uid = newUuidV7();
    outbox.enqueueCreate({
      route: "team",
      projectId: PID_A,
      uid,
      payload: wire({ uid }),
    });
    const t0 = Date.now();
    const r = await flushAll({ ...deps, timeoutMs: 200 });
    expect(r).toMatchObject({ sent: 0, remaining: 1 });
    expect(Date.now() - t0).toBeLessThan(2000);
  });
});

describe("drain-time re-check (Phase 6)", () => {
  const binding = {
    url: "http://k.test",
    scope: "s1",
    projectKey: "/repo",
    projectId: PID_A,
    namespace: null,
  };

  it("should dead-letter a refused row without sending it and send an accepted one", async () => {
    const { server, outbox, deps } = await setup();
    const moved: Array<{ uid: string | null; reason: string }> = [];
    const ok = newUuidV7();
    const bad = newUuidV7();
    for (const uid of [ok, bad]) {
      outbox.enqueueCreate({
        route: "team",
        projectId: PID_A,
        uid,
        payload: wire({ uid }),
        binding,
      });
    }
    outbox.enqueueDelete({
      route: "team",
      projectId: PID_A,
      targetRemoteId: 77,
      binding,
    });
    const r = await drainOutbox({
      ...deps,
      check: async (row) =>
        row.uid === ok ? { ok: true } : { deadLetter: "url-changed" },
      deadLetter: (row, reason) => {
        moved.push({ uid: row.uid, reason });
        outbox.markSent(row.id);
      },
    });
    expect(r).toMatchObject({ sent: 1, deadLettered: 2, remaining: 0 });
    expect(moved.map((m) => m.reason)).toEqual(["url-changed", "url-changed"]);
    expect(server.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
    expect(
      server.calls.filter((c) => c.endsWith("/observations")),
    ).toHaveLength(1);
  });

  it("should keep a row that must wait, backed off and unsent", async () => {
    const { server, outbox, deps } = await setup();
    const uid = newUuidV7();
    outbox.enqueueCreate({
      route: "team",
      projectId: PID_A,
      uid,
      payload: wire({ uid }),
      binding,
    });
    const r = await drainOutbox({
      ...deps,
      check: async () => ({ wait: true }),
    });
    expect(r).toMatchObject({ sent: 0, deadLettered: 0, remaining: 1 });
    expect(server.calls.filter((c) => c.startsWith("POST"))).toEqual([]);
    expect(outbox.due(10)).toHaveLength(0);
  });

  it("should never re-sweep a dead-lettered create", async () => {
    const { s, outbox } = await setup();
    const db = s.getRawDb();
    const id = addLocal(s, "row");
    const uid = ensureObservationUid(db, id)!;
    db.prepare(
      `INSERT INTO knowledge_dead_letter (route, project_id, kind, uid, payload, reason, queued_at, moved_at)
       VALUES ('team', ?, 'create', ?, '{}', 'url-changed', 1, 1)`,
    ).run(PID_A, uid);
    db.prepare(
      "INSERT INTO knowledge_sync_state VALUES ('/repo', 'team', ?, 0, 1)",
    ).run(PID_A);
    const n = sweepUnsynced({ db, outbox, payloadFor: () => ({}) });
    expect(n).toBe(0);
  });
});
