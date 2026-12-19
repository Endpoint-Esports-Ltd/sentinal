import { describe, expect, it } from "bun:test";
import {
  PID_A,
  PID_B,
  PID_C,
  body,
  makeApp,
  obs,
} from "../testing/app-fixture.js";

describe("health and meta", () => {
  it("should serve /healthz without auth", async () => {
    const { call } = await makeApp();
    const r = await call("GET", "/healthz");
    expect(r.status).toBe(200);
    expect(await body(r)).toEqual({ status: "ok" });
  });

  it("should answer /readyz 503 until ready", async () => {
    let ready = false;
    const { call } = await makeApp({
      readiness: async () => ({ ok: ready, checks: { model: ready } }),
    });
    const r1 = await call("GET", "/readyz");
    expect(r1.status).toBe(503);
    expect((await body(r1)).checks).toEqual({ model: false });
    ready = true;
    expect((await call("GET", "/readyz")).status).toBe(200);
  });

  it("should describe the server in /v1/meta", async () => {
    const { call } = await makeApp();
    const m = await body(await call("GET", "/v1/meta", { as: "alice" }));
    expect(m.protocol).toBe(1);
    expect(m.embeddingModel.modelKey).toBe("fake|fp32|384");
    expect(m.capabilities).toContain("session-context");
    expect(m.capabilities).toContain("admin-namespaces");
    expect(m.capabilities).toContain("aliases");
    expect(m.capabilities).toContain("usage");
    expect(m.capabilities).toContain("namespaces");
  });
});

describe("locate", () => {
  it("should answer unknown identically for unknown, forbidden and malformed ids", async () => {
    const { call } = await makeApp();
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs(),
    });
    await call("POST", `/v1/projects/${PID_B}/observations`, {
      as: "alice",
      body: obs(),
    });
    const r = await body(
      await call("POST", "/v1/locate", {
        as: "narrow",
        body: { projectIds: [PID_A, PID_B, PID_C, "garbage"] },
      }),
    );
    expect(r.results[PID_A]).toEqual({ namespace: "default" });
    expect(r.results[PID_B]).toEqual({ unknown: true });
    expect(r.results[PID_C]).toEqual({ unknown: true });
    expect(r.results.garbage).toEqual({ unknown: true });
  });

  it("should reject 101 ids", async () => {
    const { call } = await makeApp();
    const projectIds = Array.from({ length: 101 }, () => PID_A);
    expect(
      (await call("POST", "/v1/locate", { as: "alice", body: { projectIds } }))
        .status,
    ).toBe(400);
  });

  it("should rate-limit per principal with retry-after", async () => {
    const { call } = await makeApp({ locateRatePerMin: 3 });
    const go = (as: string) =>
      call("POST", "/v1/locate", { as, body: { projectIds: [PID_A] } });
    for (let i = 0; i < 3; i++) expect((await go("alice")).status).toBe(200);
    const limited = await go("alice");
    expect(limited.status).toBe(429);
    expect((await body(limited)).error).toBe("RATE_LIMITED");
    expect(Number(limited.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await go("bob")).status).toBe(200);
  });
});

describe("assignment", () => {
  const url = (pid: string) => `/v1/projects/${pid}/assignment`;

  it("should assign (201), confirm (200) and refuse a move (409)", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "team-a");
    const r1 = await call("PUT", url(PID_A), {
      as: "alice",
      body: { namespace: "default" },
    });
    expect(r1.status).toBe(201);
    expect(await body(r1)).toEqual({
      namespace: "default",
      status: "assigned",
    });
    const r2 = await call("PUT", url(PID_A), {
      as: "alice",
      body: { namespace: "default" },
    });
    expect(r2.status).toBe(200);
    expect((await body(r2)).status).toBe("unchanged");
    const r3 = await call("PUT", url(PID_A), {
      as: "admin",
      body: { namespace: "team-a" },
    });
    expect(r3.status).toBe(409);
    expect((await body(r3)).error).toBe("PROJECT_ALREADY_ASSIGNED");
  });

  it("should 404 when assigned elsewhere and unreadable", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "secret");
    await call("PUT", url(PID_A), {
      as: "admin",
      body: { namespace: "secret" },
    });
    const r = await call("PUT", url(PID_A), {
      as: "grants",
      body: { namespace: "default" },
    });
    expect(r.status).toBe(404);
  });

  it("should 403 an unwritable or unknown target without naming it", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "team-b");
    const unwritable = await call("PUT", url(PID_A), {
      as: "grants",
      body: { namespace: "team-b" },
    });
    const unknown = await call("PUT", url(PID_A), {
      as: "grants",
      body: { namespace: "ghost" },
    });
    expect([unwritable.status, unknown.status]).toEqual([403, 403]);
    const [a, b] = [await unwritable.text(), await unknown.text()];
    expect(a).toBe(b);
    expect(a).not.toContain("team-b");
  });

  it("should say NAMESPACE_NOT_FOUND only to a wildcard writer", async () => {
    const { call } = await makeApp();
    const r = await call("PUT", url(PID_A), {
      as: "alice",
      body: { namespace: "ghost" },
    });
    expect(r.status).toBe(404);
    expect((await body(r)).error).toBe("NAMESPACE_NOT_FOUND");
  });
});
