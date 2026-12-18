import { describe, expect, it } from "bun:test";
import {
  PID_A,
  PID_B,
  PID_C,
  body,
  makeApp,
  obs,
} from "../testing/app-fixture.js";

const P = (pid = PID_A) => `/v1/projects/${pid}`;

describe("maintenance routes", () => {
  it("should require admin and report stats", async () => {
    const { call } = await makeApp();
    await call("POST", `${P()}/observations`, { as: "alice", body: obs() });
    expect(
      (
        await call("POST", `${P()}/admin/maintain`, {
          as: "alice",
          body: { action: "stats" },
        })
      ).status,
    ).toBe(403);
    const r = await body(
      await call("POST", `${P()}/admin/maintain`, {
        as: "admin",
        body: { action: "stats" },
      }),
    );
    expect(r.stats.total).toBe(1);
    expect(
      (
        await call("POST", `${P()}/admin/maintain`, {
          as: "admin",
          body: { action: "explode" },
        })
      ).status,
    ).toBe(400);
  });

  it("should purge private rows for an admin, and admin reads still see none", async () => {
    const { call } = await makeApp();
    await call("POST", `${P()}/observations`, {
      as: "bob",
      body: obs({ visibility: "private", title: "bob secret" }),
    });
    await call("POST", `${P()}/observations`, { as: "bob", body: obs() });
    expect(
      (
        await call("POST", `${P()}/admin/purge-private`, {
          as: "alice",
          body: {},
        })
      ).status,
    ).toBe(403);
    const r = await call("POST", `${P()}/admin/purge-private`, {
      as: "admin",
      body: { author: "bob" },
    });
    const text = await r.text();
    expect(JSON.parse(text)).toEqual({ deleted: 1 });
    expect(text).not.toContain("secret");
    const stats = await body(await call("GET", `${P()}/stats`, { as: "bob" }));
    expect(stats.total).toBe(1);
  });
});

describe("recall canary route", () => {
  it("should run the canary for an admin, set the gauges and refuse others", async () => {
    const { call, setEmbedderReady, drain } = await makeApp();
    setEmbedderReady(true);
    for (let i = 0; i < 3; i++) {
      await call("POST", `${P()}/observations`, {
        as: "alice",
        body: obs({ title: `canary probe ${i}` }),
      });
    }
    await drain();
    expect(
      (await call("POST", `${P()}/admin/canary`, { as: "alice", body: {} }))
        .status,
    ).toBe(403);
    const r = await body(
      await call("POST", `${P()}/admin/canary`, { as: "admin", body: {} }),
    );
    // The in-memory storage has one (exact) vector path: full recall.
    expect(r).toEqual({
      recallAt10: 1,
      queries: 3,
      threshold: 0.95,
      pass: true,
      plan: "exact",
    });
    const text = await (
      await call("GET", "/metrics", { ip: "127.0.0.1" })
    ).text();
    expect(text).toContain("sentinal_recall_canary 1\n");
    expect(text).toContain("sentinal_recall_canary_pass 1\n");
  });

  it("should answer 503 while the embedder is not ready", async () => {
    const { call } = await makeApp();
    await call("POST", `${P()}/observations`, { as: "alice", body: obs() });
    const r = await call("POST", `${P()}/admin/canary`, {
      as: "admin",
      body: {},
    });
    expect(r.status).toBe(503);
    expect((await body(r)).error).toBe("MODEL_NOT_READY");
  });
});

describe("related search", () => {
  it("should search permitted targets and report the rest as unknown", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "team-b");
    await addNamespace("t1", "secret");
    await call("POST", `${P(PID_A)}/observations`, {
      as: "alice",
      body: obs({ title: "bun sql postgres", namespace: "default" }),
    });
    await call("POST", `${P(PID_B)}/observations`, {
      as: "alice",
      body: obs({ title: "bun sql postgres too", namespace: "team-b" }),
    });
    await call("POST", `${P(PID_C)}/observations`, {
      as: "alice",
      body: obs({ title: "bun sql postgres secret", namespace: "secret" }),
    });
    const r = await body(
      await call("POST", "/v1/search/related", {
        as: "grants",
        body: {
          query: "postgres",
          targets: [
            { namespace: "default", projectId: PID_A },
            { namespace: "team-b", projectId: PID_B },
            { namespace: "secret", projectId: PID_C },
            { namespace: "team-a", projectId: PID_A },
          ],
        },
      }),
    );
    expect(r.targets[PID_C]).toEqual({ unknown: true });
    expect(r.targets[PID_B]).toEqual({ ok: true });
    expect(r.targets[PID_A]).toEqual({ ok: true });
    const projects = r.results.map((x: { projectId: string }) => x.projectId);
    expect(new Set(projects)).toEqual(new Set([PID_A, PID_B]));
    expect(JSON.stringify(r)).not.toContain("secret");
  });

  it("should report a namespace mismatch as unknown", async () => {
    const { call } = await makeApp();
    await call("POST", `${P(PID_A)}/observations`, {
      as: "alice",
      body: obs({ title: "postgres" }),
    });
    const r = await body(
      await call("POST", "/v1/search/related", {
        as: "alice",
        body: {
          query: "postgres",
          targets: [{ namespace: "other", projectId: PID_A }],
        },
      }),
    );
    expect(r).toEqual({ results: [], targets: { [PID_A]: { unknown: true } } });
  });
});
