import { describe, it, expect } from "bun:test";
import { newUuidV7 } from "../protocol/index.js";
import { PID_A, PID_B, obs } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import { KnowledgeHttp, KnowledgeHttpError } from "./http.js";

const SERVER = { name: "team", url: "http://k.test" };

async function setup() {
  const s = await fakeServer();
  let bearer = "alice";
  const http = new KnowledgeHttp(SERVER, () => bearer, {
    fetch: s.fetch,
    sleep: async () => {},
    random: () => 0.5,
  });
  return {
    s,
    http,
    as: (b: string) => {
      bearer = b;
    },
  };
}

describe("SyncEndpoints", () => {
  it("should assign a project and report unchanged on a repeat", async () => {
    const { http } = await setup();
    const r1 = await http.assign(PID_B, {
      namespace: "default",
      displayName: "b",
    });
    expect(r1.status).toBe("assigned");
    const r2 = await http.assign(PID_B, { namespace: "default" });
    expect(r2.status).toBe("unchanged");
  });

  it("should put a spec, append events idempotently and read metrics", async () => {
    const { http } = await setup();
    await http.createObservation(PID_A, obs());
    const put = await http.putSpec(PID_A, "plan-a", {
      title: "Plan A",
      status: "IN_PROGRESS",
      tasks: [{ position: 0, title: "T1", status: "pending" }],
    });
    expect(put.status).toBe("created");
    const ev = { uid: newUuidV7(), type: "phase", payload: { a: 1 }, at: 1 };
    const a1 = await http.postSpecEvents(PID_A, "plan-a", [ev]);
    expect(a1.inserted).toBe(1);
    const a2 = await http.postSpecEvents(PID_A, "plan-a", [ev]);
    expect(a2.duplicates).toBe(1);
    const m = await http.specMetrics(PID_A, "plan-a");
    expect(m.spec?.title).toBe("Plan A");
    expect(m.tasks).toHaveLength(1);
  });

  it("should list project and namespace notifications and mark them read", async () => {
    const { s, http, as } = await setup();
    await http.createObservation(PID_A, obs());
    as("bob");
    await s.call("POST", `/v1/projects/${PID_A}/notifications`, {
      as: "bob",
      body: { uid: newUuidV7(), type: "info", title: "hello" },
    });
    await s.call("POST", `/v1/namespaces/default/notifications`, {
      as: "admin",
      body: { uid: newUuidV7(), type: "warning", title: "global" },
    });
    as("alice");
    const p = await http.listNotifications(PID_A);
    expect(p.map((n) => n.title)).toContain("hello");
    const g = await http.listNamespaceNotifications("default");
    expect(g.map((n) => n.title)).toContain("global");
    const marked = await http.markNotificationsRead(p.map((n) => n.id));
    expect(marked).toBeGreaterThan(0);
    expect(await http.listNotifications(PID_A)).toHaveLength(0);
  });

  it("should promote a private row (author only) and set shared", async () => {
    const { http, as } = await setup();
    const w = await http.createObservation(
      PID_A,
      obs({ visibility: "private", type: "decision" }),
    );
    as("bob");
    const denied = await http.promote(PID_A, w.id).catch((e: unknown) => e);
    expect((denied as KnowledgeHttpError).status).toBeGreaterThanOrEqual(403);
    as("alice");
    expect((await http.promote(PID_A, w.id)).status).toBe("updated");
    expect((await http.share(PID_A, w.id, true)).status).toBe("updated");
    const [row] = await http.getObservations(PID_A, [w.id]);
    expect(row?.visibility).toBe("team");
    expect(row?.shared).toBe(true);
  });

  it("should run admin maintain only for an admin", async () => {
    const { http, as } = await setup();
    await http.createObservation(PID_A, obs());
    const denied = await http
      .maintain(PID_A, { action: "stats" })
      .catch((e: unknown) => e);
    expect(denied).toBeInstanceOf(KnowledgeHttpError);
    as("admin");
    const r = await http.maintain(PID_A, { action: "stats" });
    expect(r.stats?.total).toBe(1);
    const ns = await http.adminNamespaces();
    expect(ns.map((n) => n.name)).toContain("default");
  });

  it("should mark hits used and list the caller's namespaces", async () => {
    const { s, http, as } = await setup();
    const w = await http.createObservation(PID_A, obs());
    expect(await http.markUsed(PID_A, [w.id])).toBe(1);
    const [row] = await http.getObservations(PID_A, [w.id]);
    expect(row?.useCount).toBe(1);
    await s.addNamespace("t1", "team-b");
    expect(await http.namespaces({ access: "write" })).toEqual([
      "default",
      "team-b",
    ]);
    as("reader");
    expect(await http.namespaces({ access: "write" })).toEqual([]);
    expect(await http.namespaces()).toEqual(["default", "team-b"]);
    as("narrow");
    expect(await http.namespaces({ access: "write", project: PID_B })).toEqual(
      [],
    );
  });
});
