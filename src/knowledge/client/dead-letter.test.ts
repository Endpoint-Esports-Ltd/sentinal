import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { ensureOutboxTable } from "../../memory/migrations-v17.js";
import { ensureOutboxSyncTables } from "../../memory/migrations-v18.js";
import {
  DeadLetterStore,
  checkBinding,
  type Binding,
  type ProjectNow,
} from "./dead-letter.js";
import { OutboxStore, openOutbox } from "./outbox.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

const B: Binding = {
  url: "http://k.test",
  scope: "s1",
  projectKey: "/repo",
  projectId: "p1",
  namespace: "default",
};
const SERVER = { url: "http://k.test", scope: "s1" };
const ROUTED: ProjectNow = {
  kind: "routed",
  route: "team",
  projectId: "p1",
  namespace: "default",
};
const row = { route: "team", projectId: "p1" };

function db() {
  const d = new Database(":memory:");
  ensureOutboxTable(d);
  ensureOutboxSyncTables(d);
  return d;
}

describe("checkBinding", () => {
  it("should pass an unchanged binding", () => {
    expect(checkBinding(row, B, SERVER, ROUTED)).toEqual({ ok: true });
  });

  it("should dead-letter an unbound row", () => {
    expect(checkBinding(row, null, SERVER, ROUTED)).toEqual({
      deadLetter: "unbound",
    });
  });

  it("should dead-letter a removed route, a url change and a principal change", () => {
    expect(checkBinding(row, B, null, ROUTED)).toEqual({
      deadLetter: "route-removed",
    });
    expect(
      checkBinding(row, B, { ...SERVER, url: "http://evil.test" }, ROUTED),
    ).toEqual({ deadLetter: "url-changed" });
    expect(checkBinding(row, B, { ...SERVER, scope: "s2" }, ROUTED)).toEqual({
      deadLetter: "principal-changed",
    });
  });

  it("should dead-letter a project that now resolves elsewhere", () => {
    expect(checkBinding(row, B, SERVER, { ...ROUTED, route: "other" })).toEqual(
      { deadLetter: "project-rerouted" },
    );
    expect(
      checkBinding(row, B, SERVER, { ...ROUTED, projectId: "p2" }),
    ).toEqual({ deadLetter: "project-id-changed" });
    expect(
      checkBinding(row, B, SERVER, { ...ROUTED, namespace: "team-b" }),
    ).toEqual({ deadLetter: "namespace-changed" });
    expect(checkBinding(row, B, SERVER, { kind: "gone" })).toEqual({
      deadLetter: "project-not-routed",
    });
  });

  it("should accept the namespace an auto-assigned write landed in", () => {
    expect(
      checkBinding(row, { ...B, namespace: null }, SERVER, {
        ...ROUTED,
        namespace: "hcd",
      }),
    ).toEqual({ ok: true });
    expect(
      checkBinding(row, B, SERVER, { ...ROUTED, namespace: null }),
    ).toEqual({ ok: true });
  });

  it("should wait when the project cannot be resolved right now", () => {
    expect(checkBinding(row, B, SERVER, { kind: "wait" })).toEqual({
      wait: true,
    });
  });
});

describe("outbox bindings + DeadLetterStore", () => {
  it("should store the binding with the row and keep it on a merge", () => {
    const d = db();
    const o = new OutboxStore(d);
    o.enqueueCreate({
      route: "team",
      projectId: "p1",
      uid: "u1",
      payload: { title: "t" },
      binding: B,
    });
    o.enqueuePatch({
      route: "team",
      projectId: "p1",
      uid: "u1",
      patch: { title: "t2" },
      binding: { ...B, scope: "other" },
    });
    const [r] = o.all();
    expect(r!.binding).toEqual(B);
    expect(r!.payload.title).toBe("t2");
  });

  it("should move a row with its binding, count it, and never auto-requeue", () => {
    const d = db();
    const o = new OutboxStore(d);
    const dl = new DeadLetterStore(d, o);
    o.enqueueCreate({
      route: "team",
      projectId: "p1",
      uid: "u1",
      payload: { title: "t" },
      localId: 3,
      binding: B,
    });
    dl.move(o.all()[0]!, "url-changed");
    expect(o.count()).toBe(0);
    expect(dl.count()).toBe(1);
    const [l] = dl.list();
    expect(l).toMatchObject({
      kind: "create",
      uid: "u1",
      reason: "url-changed",
      projectKey: "/repo",
      url: "http://k.test",
      localId: 3,
    });
    expect(o.isDeadLettered("team", "u1")).toBe(true);
    o.wake();
    expect(o.count()).toBe(0);
  });

  it("should requeue a create with the new binding and drop on request", () => {
    const d = db();
    const o = new OutboxStore(d);
    const dl = new DeadLetterStore(d, o);
    for (const uid of ["u1", "u2"]) {
      o.enqueueCreate({
        route: "team",
        projectId: "p1",
        uid,
        payload: {},
        binding: B,
      });
    }
    for (const r of o.all()) dl.move(r, "principal-changed");
    const [a, b] = dl.list();
    const nb = { ...B, scope: "s2" };
    expect(
      dl.requeue(a!.id, { route: "team", projectId: "p1", binding: nb }),
    ).toBe("requeued");
    expect(o.all()[0]!.binding).toEqual(nb);
    expect(o.isDeadLettered("team", "u1")).toBe(false);
    expect(dl.drop(b!.id)).toBe(1);
    expect(dl.count()).toBe(0);
  });

  it("should refuse to requeue a patch or delete onto another route or project", () => {
    const d = db();
    const o = new OutboxStore(d);
    const dl = new DeadLetterStore(d, o);
    o.enqueueDelete({
      route: "team",
      projectId: "p1",
      targetRemoteId: 9,
      binding: B,
    });
    dl.move(o.all()[0]!, "principal-changed");
    const [l] = dl.list();
    expect(
      dl.requeue(l!.id, { route: "team", projectId: "p2", binding: B }),
    ).toBe("refused");
    expect(
      dl.requeue(l!.id, { route: "team", projectId: "p1", binding: B }),
    ).toBe("requeued");
    expect(o.all()[0]).toMatchObject({ kind: "delete", targetRemoteId: 9 });
  });

  it("should cancel a dead-lettered create when its handle is deleted", () => {
    const d = db();
    const o = new OutboxStore(d);
    const dl = new DeadLetterStore(d, o);
    o.enqueueCreate({
      route: "team",
      projectId: "p1",
      uid: "u1",
      payload: {},
      binding: B,
    });
    dl.move(o.all()[0]!, "url-changed");
    expect(
      o.enqueueDelete({
        route: "team",
        projectId: "p1",
        uid: "u1",
        binding: B,
      }),
    ).toBe("cancelled");
    expect(dl.count()).toBe(0);
    expect(o.count()).toBe(0);
  });

  it("should create the tables in a separate outbox DB", () => {
    tmp = realpathSync(makeTmpDir());
    const mem = new Database(":memory:");
    const { store, separate } = openOutbox({
      memoryDb: mem,
      env: { SENTINAL_KNOWLEDGE_OUTBOX_DIR: join(tmp, "ob") },
    });
    store.enqueueCreate({
      route: "team",
      projectId: "p1",
      uid: "u1",
      payload: {},
      binding: B,
    });
    expect(store.all()[0]!.binding).toEqual(B);
    expect(new DeadLetterStore(separate!, store).count()).toBe(0);
    separate!.close();
  });
});
