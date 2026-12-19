import { describe, it, expect, afterEach } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, realpathSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { ensureOutboxTable } from "../../memory/migrations-v17.js";
import { OutboxStore, openOutbox } from "./outbox.js";

let tmp = "";
const dbs: Database[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) d.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

function store(now = () => 1000) {
  const d = new Database(":memory:");
  dbs.push(d);
  ensureOutboxTable(d);
  return new OutboxStore(d, now);
}

const base = { route: "team", projectId: "pid1_x" };

describe("OutboxStore", () => {
  it("should enqueue a create once per uid and report hasCreate", () => {
    const o = store();
    o.enqueueCreate({ ...base, uid: "u1", payload: { title: "a" } });
    o.enqueueCreate({ ...base, uid: "u1", payload: { title: "b" } });
    expect(o.count()).toBe(1);
    expect(o.hasCreate("team", "u1")).toBe(true);
    expect(o.hasCreate("other", "u1")).toBe(false);
  });

  it("should merge a patch into a queued create", () => {
    const o = store();
    o.enqueueCreate({
      ...base,
      uid: "u1",
      payload: { title: "a", content: "c" },
    });
    o.enqueuePatch({ ...base, uid: "u1", patch: { title: "b" } });
    const rows = o.all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ title: "b", content: "c" });
  });

  it("should keep fields the create cannot carry as a separate patch", () => {
    const o = store();
    o.enqueueCreate({ ...base, uid: "u1", payload: { title: "a" } });
    o.enqueuePatch({
      ...base,
      uid: "u1",
      patch: { title: "b", invalidatedAt: 5 },
    });
    const rows = o.all();
    expect(rows.map((r) => r.kind).sort()).toEqual(["create", "patch"]);
    expect(rows.find((r) => r.kind === "patch")!.payload).toEqual({
      invalidatedAt: 5,
    });
  });

  it("should merge successive patches of one target", () => {
    const o = store();
    o.enqueuePatch({
      ...base,
      targetRemoteId: 7,
      patch: { title: "a", tags: ["x"] },
    });
    o.enqueuePatch({ ...base, targetRemoteId: 7, patch: { title: "b" } });
    const rows = o.all();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.payload).toEqual({ title: "b", tags: ["x"] });
  });

  it("should cancel a queued create and its patches on delete", () => {
    const o = store();
    o.enqueueCreate({ ...base, uid: "u1", payload: { title: "a" } });
    o.enqueuePatch({ ...base, uid: "u1", patch: { invalidatedAt: 1 } });
    expect(o.enqueueDelete({ ...base, uid: "u1" })).toBe("cancelled");
    expect(o.count()).toBe(0);
  });

  it("should supersede queued patches with one delete", () => {
    const o = store();
    o.enqueuePatch({ ...base, targetRemoteId: 7, patch: { title: "a" } });
    expect(o.enqueueDelete({ ...base, targetRemoteId: 7 })).toBe("queued");
    expect(o.enqueueDelete({ ...base, targetRemoteId: 7 })).toBe("queued");
    const rows = o.all();
    expect(rows.map((r) => r.kind)).toEqual(["delete"]);
  });

  it("should return due rows in order and back off failed ones", () => {
    let now = 1000;
    const o = store(() => now);
    o.enqueueCreate({ ...base, uid: "u1", payload: {} });
    o.enqueueCreate({ ...base, uid: "u2", payload: {} });
    const [a] = o.due(10);
    expect(o.due(10).map((r) => r.uid)).toEqual(["u1", "u2"]);
    o.markFailed(a!.id, "boom", { random: () => 0 });
    expect(o.due(10).map((r) => r.uid)).toEqual(["u2"]);
    now += 60_000;
    expect(o.due(10).map((r) => r.uid)).toEqual(["u1", "u2"]);
    expect(o.all()[0]!.attempts).toBe(1);
    expect(o.all()[0]!.lastError).toBe("boom");
  });

  it("should park a refused row so it is never due but still counted", () => {
    const o = store();
    o.enqueueCreate({ ...base, uid: "u1", payload: {} });
    o.park(o.due(1)[0]!.id, "400 invalid");
    expect(o.due(10)).toEqual([]);
    expect(o.count()).toBe(1);
    expect(o.parked()).toHaveLength(1);
  });

  it("should list pending creates for read-your-writes", () => {
    const o = store();
    o.enqueueCreate({
      ...base,
      uid: "u1",
      payload: { title: "a" },
      localId: 4,
    });
    o.enqueueCreate({
      route: "team",
      projectId: "pid1_y",
      uid: "u2",
      payload: {},
    });
    const p = o.pendingCreates("team", "pid1_x");
    expect(p.map((r) => r.uid)).toEqual(["u1"]);
    expect(p[0]!.localId).toBe(4);
  });

  it("should mark a row sent by deleting it", () => {
    const o = store();
    o.enqueueCreate({ ...base, uid: "u1", payload: {} });
    o.markSent(o.due(1)[0]!.id);
    expect(o.count()).toBe(0);
  });
});

describe("openOutbox", () => {
  it("should use the memory DB by default", () => {
    const d = new Database(":memory:");
    dbs.push(d);
    ensureOutboxTable(d);
    const r = openOutbox({ memoryDb: d, env: {} });
    expect(r.separate).toBeNull();
    r.store.enqueueCreate({ ...base, uid: "u", payload: {} });
    expect(
      (d.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }).n,
    ).toBe(1);
  });

  it("should put the outbox in <dir>/outbox.db with mode 0600 when overridden", () => {
    tmp = realpathSync(makeTmpDir());
    const dir = join(tmp, "vol");
    const d = new Database(":memory:");
    dbs.push(d);
    const r = openOutbox({
      memoryDb: d,
      env: { SENTINAL_KNOWLEDGE_OUTBOX_DIR: dir },
    });
    expect(r.separate).not.toBeNull();
    dbs.push(r.separate!);
    r.store.enqueueCreate({ ...base, uid: "u", payload: {} });
    const file = join(dir, "outbox.db");
    expect(existsSync(file)).toBe(true);
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });
});
