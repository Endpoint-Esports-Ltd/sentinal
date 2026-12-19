import { describe, expect, it } from "bun:test";
import { newUuidV7 } from "../../protocol/index.js";
import { PID_A, PID_C, body, makeApp, obs } from "../testing/app-fixture.js";

const proj = (pid = PID_A) => `/v1/projects/${pid}/notifications`;
const nsPath = (ns: string) => `/v1/namespaces/${ns}/notifications`;
const note = (title = "hi") => ({ uid: newUuidV7(), type: "warning", title });

async function setup() {
  const app = await makeApp();
  await app.call("POST", `/v1/projects/${PID_A}/observations`, {
    as: "alice",
    body: obs(),
  });
  return app;
}

describe("notification routes", () => {
  it("should create idempotently and list unread per subject", async () => {
    const { call } = await setup();
    const n = note("p");
    const a = await call("POST", proj(), { as: "alice", body: n });
    expect(a.status).toBe(201);
    const { id } = await body(a);
    const b = await call("POST", proj(), { as: "alice", body: n });
    expect(b.status).toBe(200);
    expect(await body(b)).toEqual({ id, status: "replayed" });
    const mark = await call("POST", "/v1/notifications/read", {
      as: "alice",
      body: { ids: [id] },
    });
    expect(await body(mark)).toEqual({ marked: 1 });
    const mine = await body(await call("GET", proj(), { as: "alice" }));
    expect(mine.notifications).toEqual([]);
    const bobs = await body(await call("GET", proj(), { as: "bob" }));
    expect(bobs.notifications.map((x: { title: string }) => x.title)).toEqual([
      "p",
    ]);
    const all = await body(
      await call("GET", `${proj()}?unread=false`, { as: "alice" }),
    );
    expect(all.notifications[0].read).toBe(true);
  });

  it("should require write to create and 404 unknown or forbidden projects", async () => {
    const { call } = await setup();
    expect(
      (await call("POST", proj(), { as: "reader", body: note() })).status,
    ).toBe(403);
    const unknown = await call("GET", proj(PID_C), { as: "alice" });
    const forbidden = await call("GET", proj(), { as: "other-tenant" });
    expect(unknown.status).toBe(404);
    expect(await unknown.text()).toBe(await forbidden.text());
  });

  it("should let only namespace admins create namespace-global notifications", async () => {
    const { call, addNamespace } = await setup();
    await addNamespace("t1", "hcd");
    expect(
      (await call("POST", nsPath("default"), { as: "alice", body: note() }))
        .status,
    ).toBe(403);
    expect(
      (await call("POST", nsPath("hcd"), { as: "grants", body: note() }))
        .status,
    ).toBe(404);
    expect(
      (await call("POST", nsPath("missing"), { as: "admin", body: note() }))
        .status,
    ).toBe(404);
    const g = await call("POST", nsPath("default"), {
      as: "admin",
      body: note("global"),
    });
    expect(g.status).toBe(201);
    // Global rows show in the namespace list and every project's list.
    const ns = await body(
      await call("GET", nsPath("default"), { as: "reader" }),
    );
    expect(ns.notifications.map((x: { title: string }) => x.title)).toEqual([
      "global",
    ]);
    const p = await body(await call("GET", proj(), { as: "bob" }));
    expect(p.notifications.map((x: { title: string }) => x.title)).toEqual([
      "global",
    ]);
    expect((await call("GET", nsPath("hcd"), { as: "grants" })).status).toBe(
      404,
    );
  });

  it("should not mark notifications of unreadable namespaces", async () => {
    const { call, addNamespace } = await setup();
    await addNamespace("t1", "secret");
    const s = await body(
      await call("POST", nsPath("secret"), { as: "admin", body: note() }),
    );
    const r = await call("POST", "/v1/notifications/read", {
      as: "grants",
      body: { ids: [s.id] },
    });
    expect(await body(r)).toEqual({ marked: 0 });
  });

  it("should not let a project-restricted token mark other projects' rows", async () => {
    const { call } = await setup();
    await call("POST", `/v1/projects/${PID_C}/observations`, {
      as: "alice",
      body: obs(),
    });
    const other = await body(
      await call("POST", proj(PID_C), { as: "alice", body: note() }),
    );
    const own = await body(
      await call("POST", proj(PID_A), { as: "alice", body: note() }),
    );
    const global = await body(
      await call("POST", nsPath("default"), { as: "admin", body: note() }),
    );
    const r = await call("POST", "/v1/notifications/read", {
      as: "narrow",
      body: { ids: [other.id, own.id, global.id] },
    });
    expect(await body(r)).toEqual({ marked: 2 });
  });

  it("should refuse a uid already used for another project (409)", async () => {
    const { call } = await setup();
    await call("POST", `/v1/projects/${PID_C}/observations`, {
      as: "alice",
      body: obs(),
    });
    const n = note();
    const first = await call("POST", proj(PID_A), { as: "alice", body: n });
    expect(first.status).toBe(201);
    const again = await call("POST", proj(PID_A), { as: "alice", body: n });
    expect(again.status).toBe(200);
    expect((await body(again)).status).toBe("replayed");
    const elsewhere = await call("POST", proj(PID_C), { as: "alice", body: n });
    expect(elsewhere.status).toBe(409);
    expect((await body(elsewhere)).error).toBe("UID_CONFLICT");
    const global = await call("POST", nsPath("default"), {
      as: "admin",
      body: n,
    });
    expect(global.status).toBe(409);
  });
});
