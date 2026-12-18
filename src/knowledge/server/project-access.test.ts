import { describe, expect, it } from "bun:test";
import { PID_A, PID_C, body, makeApp, obs } from "./testing/app-fixture.js";

const write = (pid: string) => `/v1/projects/${pid}/observations`;

describe("assign-on-first-write", () => {
  it("should assign to the only writable namespace", async () => {
    const { call, storage } = await makeApp();
    const r = await call("POST", write(PID_A), { as: "alice", body: obs() });
    expect(r.status).toBe(201);
    expect(
      await storage.getAssignment({ tenantId: "t1", subject: "x" }, PID_A),
    ).toBe("default");
  });

  it("should return 409 listing only writable namespaces when several fit", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "team-a");
    await addNamespace("t1", "team-b");
    await addNamespace("t1", "secret");
    const r = await call("POST", write(PID_A), { as: "grants", body: obs() });
    expect(r.status).toBe(409);
    const b = await body(r);
    expect(b.error).toBe("PROJECT_UNASSIGNED");
    expect(b.writableNamespaces).toEqual(["default", "team-a"]);
  });

  it("should honour a writable hint and ignore an unwritable one", async () => {
    const { call, addNamespace, storage } = await makeApp();
    await addNamespace("t1", "team-a");
    await addNamespace("t1", "team-b");
    const unwritable = await call("POST", write(PID_A), {
      as: "grants",
      body: obs({ namespace: "team-b" }),
    });
    expect(unwritable.status).toBe(409);
    expect(await unwritable.text()).not.toContain('"team-b"');
    const unknown = await call("POST", write(PID_A), {
      as: "grants",
      body: obs({ namespace: "nope" }),
    });
    expect(unknown.status).toBe(409);
    expect(await unknown.text()).not.toContain("nope");
    const ok = await call("POST", write(PID_A), {
      as: "grants",
      body: obs({ namespace: "team-a" }),
    });
    expect(ok.status).toBe(201);
    expect(
      await storage.getAssignment({ tenantId: "t1", subject: "x" }, PID_A),
    ).toBe("team-a");
  });

  it("should never assign a project outside the caller's allowlist", async () => {
    const { call, storage } = await makeApp();
    const r = await call("POST", write(PID_C), { as: "narrow", body: obs() });
    expect(r.status).toBe(404);
    expect(
      await storage.getAssignment({ tenantId: "t1", subject: "x" }, PID_C),
    ).toBeNull();
  });

  it("should 404 a read of an unassigned project", async () => {
    const { call } = await makeApp();
    expect(
      (await call("GET", `/v1/projects/${PID_A}/stats`, { as: "alice" }))
        .status,
    ).toBe(404);
  });
});
