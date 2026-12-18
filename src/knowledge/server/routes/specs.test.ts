import { describe, expect, it } from "bun:test";
import { newUuidV7 } from "../../protocol/index.js";
import { PID_A, PID_C, body, makeApp, obs } from "../testing/app-fixture.js";

const base = (pid = PID_A) => `/v1/projects/${pid}/specs`;
const snap = {
  title: "Plan",
  status: "IN_PROGRESS",
  startedAt: 1000,
  tasks: [
    {
      position: 0,
      title: "T1",
      status: "complete",
      startedAt: 1000,
      completedAt: 2000,
    },
    { position: 1, title: "T2", status: "pending" },
  ],
};

async function setup() {
  const app = await makeApp();
  await app.call("POST", `/v1/projects/${PID_A}/observations`, {
    as: "alice",
    body: obs(),
  });
  return app;
}

describe("spec routes", () => {
  it("should upsert idempotently and read back", async () => {
    const { call } = await setup();
    const a = await call("PUT", `${base()}/plan-a`, {
      as: "alice",
      body: snap,
    });
    expect(a.status).toBe(201);
    expect(await body(a)).toEqual({ slug: "plan-a", status: "created" });
    const b = await call("PUT", `${base()}/plan-a`, {
      as: "alice",
      body: snap,
    });
    expect(b.status).toBe(200);
    expect((await body(b)).status).toBe("unchanged");
    const got = await body(
      await call("GET", `${base()}/plan-a`, { as: "bob" }),
    );
    expect(got).toMatchObject({ slug: "plan-a", status: "IN_PROGRESS" });
    const list = await body(await call("GET", base(), { as: "reader" }));
    expect(list.specs.map((x: { slug: string }) => x.slug)).toEqual(["plan-a"]);
    expect(
      (await call("GET", `${base()}/missing`, { as: "alice" })).status,
    ).toBe(404);
  });

  it("should reject malformed slugs and snapshots", async () => {
    const { call } = await setup();
    expect(
      (await call("PUT", `${base()}/.hidden`, { as: "alice", body: snap }))
        .status,
    ).toBe(404);
    expect(
      (
        await call("PUT", `${base()}/ok`, {
          as: "alice",
          body: { title: "x" },
        })
      ).status,
    ).toBe(400);
  });

  it("should require write for PUT/POST and 404 unknown or forbidden projects", async () => {
    const { call } = await setup();
    expect(
      (await call("PUT", `${base()}/p`, { as: "reader", body: snap })).status,
    ).toBe(403);
    const unknown = await call("GET", base(PID_C), { as: "alice" });
    const forbidden = await call("GET", base(PID_A), { as: "other-tenant" });
    expect(unknown.status).toBe(404);
    expect(forbidden.status).toBe(404);
    expect(await unknown.text()).toBe(await forbidden.text());
  });

  it("should append events idempotently and list them newest first", async () => {
    const { call } = await setup();
    await call("PUT", `${base()}/p`, { as: "alice", body: snap });
    const e1 = { uid: newUuidV7(), type: "task.done", at: 1000 };
    const e2 = {
      uid: newUuidV7(),
      type: "task.done",
      at: 2000,
      payload: { n: 2 },
    };
    const r = await call("POST", `${base()}/p/events`, {
      as: "alice",
      body: { events: [e1, e2] },
    });
    expect(await body(r)).toEqual({ inserted: 2, duplicates: 0 });
    const again = await call("POST", `${base()}/p/events`, {
      as: "alice",
      body: { events: [e1] },
    });
    expect(await body(again)).toEqual({ inserted: 0, duplicates: 1 });
    const list = await body(
      await call("GET", `${base()}/p/events?limit=1`, { as: "reader" }),
    );
    expect(list.events.map((e: { uid: string }) => e.uid)).toEqual([e2.uid]);
  });

  it("should answer metrics in the sidecar SpecMetricsData shape", async () => {
    const { call } = await setup();
    await call("PUT", `${base()}/p`, { as: "alice", body: snap });
    const m = await body(
      await call("GET", `${base()}/p/metrics`, { as: "reader" }),
    );
    expect(m).toEqual({
      spec: {
        title: "Plan",
        status: "IN_PROGRESS",
        startedAt: 1000,
        completedAt: null,
      },
      tasks: [
        {
          position: 0,
          title: "T1",
          status: "complete",
          startedAt: 1000,
          completedAt: 2000,
        },
        {
          position: 1,
          title: "T2",
          status: "pending",
          startedAt: null,
          completedAt: null,
        },
      ],
    });
    const none = await body(
      await call("GET", `${base()}/nope/metrics`, { as: "reader" }),
    );
    expect(none).toEqual({ spec: null, tasks: [] });
  });
});
