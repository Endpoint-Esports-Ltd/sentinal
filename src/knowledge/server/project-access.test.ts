import { describe, expect, it } from "bun:test";
import { portableIdFromOrigin } from "../../project/portable-id.js";
import {
  PID_A,
  PID_B,
  PID_C,
  body,
  makeApp,
  obs,
} from "./testing/app-fixture.js";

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

describe("D9 namespace rules on first write", () => {
  const ORIGIN = "github.com/hcd/app";
  const PID_ORIGIN = portableIdFromOrigin(ORIGIN);
  const scope = { tenantId: "t1", subject: "x" };

  it("should assign to the one namespace whose rule matches", async () => {
    const { call, setRules, storage } = await makeApp();
    await setRules("hcd", { projectIds: [PID_A] });
    const r = await call("POST", write(PID_A), { as: "alice", body: obs() });
    expect(r.status).toBe(201);
    expect(await storage.getAssignment(scope, PID_A)).toBe("hcd");
  });

  it("should block squatting a project another namespace reserves", async () => {
    const { call, setRules, storage } = await makeApp();
    await setRules("hcd", { projectIds: [PID_A] });
    // `grants` can write default but not hcd.
    const r = await call("POST", write(PID_A), { as: "grants", body: obs() });
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("hcd");
    expect(await storage.getAssignment(scope, PID_A)).toBeNull();
    const put = await call("PUT", `/v1/projects/${PID_A}/assignment`, {
      as: "grants",
      body: { namespace: "default" },
    });
    expect(put.status).toBe(404);
    expect(await storage.getAssignment(scope, PID_A)).toBeNull();
  });

  it("should match a verified origin and ignore a forged displayName", async () => {
    const { call, setRules, storage } = await makeApp();
    await setRules("hcd", { origins: ["github.com/hcd/*"] });
    const forged = await call("POST", write(PID_A), {
      as: "grants",
      body: obs({ displayName: ORIGIN }),
    });
    expect(forged.status).toBe(201);
    expect(await storage.getAssignment(scope, PID_A)).toBe("default");
    const real = await call("POST", write(PID_ORIGIN), {
      as: "alice",
      body: obs({ displayName: ORIGIN }),
    });
    expect(real.status).toBe(201);
    expect(await storage.getAssignment(scope, PID_ORIGIN)).toBe("hcd");
  });

  it("should 409 on several rule matches, listing only writable ones", async () => {
    const { call, setRules, storage } = await makeApp();
    await setRules("team-a", { projectIds: [PID_A] });
    await setRules("hcd", { projectIds: [PID_A] });
    const r = await call("POST", write(PID_A), { as: "grants", body: obs() });
    expect(r.status).toBe(409);
    const text = await r.text();
    expect(JSON.parse(text).writableNamespaces).toEqual(["team-a"]);
    expect(text).not.toContain("hcd");
    expect(await storage.getAssignment(scope, PID_A)).toBeNull();
  });
});

describe("project aliases in access", () => {
  const scope = { tenantId: "t1", subject: "admin" };

  it("should route reads, writes and locate through the alias", async () => {
    const { call, storage } = await makeApp();
    await call("POST", write(PID_A), { as: "alice", body: obs() });
    expect(await storage.addAlias(scope, PID_B, PID_A)).toBe("created");
    const w = await call("POST", write(PID_B), { as: "alice", body: obs() });
    expect(w.status).toBe(201);
    expect(await storage.getAssignment(scope, PID_B)).toBeNull();
    const stats = await body(
      await call("GET", `/v1/projects/${PID_B}/stats`, { as: "alice" }),
    );
    expect(stats.total).toBe(2);
    const loc = await body(
      await call("POST", "/v1/locate", {
        as: "alice",
        body: { projectIds: [PID_B] },
      }),
    );
    expect(loc.results[PID_B]).toEqual({ namespace: "default" });
  });
});
