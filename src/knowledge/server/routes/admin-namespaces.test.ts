import { describe, expect, it } from "bun:test";
import {
  PID_A,
  PID_B,
  PID_C,
  body,
  makeApp,
  obs,
} from "../testing/app-fixture.js";

const NS = "/v1/admin/namespaces";
const scope = { tenantId: "t1", subject: "x" };

describe("namespace admin routes", () => {
  it("should create a namespace with admin and audit it", async () => {
    const { call, storage } = await makeApp();
    const r = await call("PUT", `${NS}/hcd`, { as: "admin" });
    expect(r.status).toBe(201);
    expect((await call("PUT", `${NS}/hcd`, { as: "admin" })).status).toBe(409);
    const audit = await storage.listAudit(scope, {
      limit: 10,
      namespaces: "*",
    });
    expect(audit[0]).toMatchObject({
      actor: "admin",
      action: "namespace.create",
    });
  });

  it("should refuse create without admin on that name", async () => {
    const { call } = await makeApp();
    expect((await call("PUT", `${NS}/hcd`, { as: "alice" })).status).toBe(403);
    expect((await call("PUT", `${NS}/hcd`, { as: "hcd-admin" })).status).toBe(
      201,
    );
    expect((await call("PUT", `${NS}/other`, { as: "hcd-admin" })).status).toBe(
      403,
    );
  });

  it("should list only namespaces the caller can read", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "hcd");
    await addNamespace("t1", "secret");
    const r = await body(await call("GET", NS, { as: "hcd-admin" }));
    expect(r.namespaces.map((n: { name: string }) => n.name)).toEqual(["hcd"]);
    const all = await body(await call("GET", NS, { as: "admin" }));
    expect(all.namespaces.map((n: { name: string }) => n.name)).toEqual([
      "default",
      "hcd",
      "secret",
    ]);
  });

  it("should delete only empty namespaces", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "hcd");
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs({ namespace: "hcd" }),
    });
    const full = await call("DELETE", `${NS}/hcd`, { as: "admin" });
    expect(full.status).toBe(409);
    expect((await body(full)).error).toBe("NAMESPACE_NOT_EMPTY");
    await addNamespace("t1", "empty");
    expect((await call("DELETE", `${NS}/empty`, { as: "admin" })).status).toBe(
      200,
    );
    expect((await call("DELETE", `${NS}/empty`, { as: "admin" })).status).toBe(
      404,
    );
    expect(
      (await call("DELETE", `${NS}/default`, { as: "admin" })).status,
    ).toBe(400);
    expect((await call("DELETE", `${NS}/hcd`, { as: "alice" })).status).toBe(
      403,
    );
  });

  it("should set rules and list assignments", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "hcd");
    const put = await call("PUT", `${NS}/hcd/rules`, {
      as: "hcd-admin",
      body: { projectIds: [PID_A], origins: ["github.com/hcd/*"] },
    });
    expect(put.status).toBe(200);
    const bad = await call("PUT", `${NS}/hcd/rules`, {
      as: "hcd-admin",
      body: { origins: ["https://github.com/x"] },
    });
    expect(bad.status).toBe(400);
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs({ displayName: "github.com/hcd/a" }),
    });
    const list = await body(
      await call("GET", `${NS}/hcd/projects`, { as: "hcd-admin" }),
    );
    expect(
      list.projects.map((p: { projectId: string }) => p.projectId),
    ).toEqual([PID_A]);
    expect(
      (await call("GET", `${NS}/hcd/projects`, { as: "alice" })).status,
    ).toBe(403);
  });
});

describe("move", () => {
  const move = (pid: string) => `/v1/projects/${pid}/move`;

  it("should move with admin on both namespaces, keeping the data", async () => {
    const { call, addNamespace, storage } = await makeApp();
    await addNamespace("t1", "hcd");
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs({ namespace: "default" }),
    });
    const r = await call("POST", move(PID_A), {
      as: "admin",
      body: { namespace: "hcd" },
    });
    expect(r.status).toBe(200);
    expect(await body(r)).toEqual({
      namespace: "hcd",
      from: "default",
      status: "moved",
    });
    expect(await storage.getAssignment(scope, PID_A)).toBe("hcd");
    const stats = await body(
      await call("GET", `/v1/projects/${PID_A}/stats`, { as: "alice" }),
    );
    expect(stats.total).toBe(1);
  });

  it("should 404 a move without admin on the source", async () => {
    const { call, addNamespace, storage } = await makeApp();
    await addNamespace("t1", "hcd");
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs({ namespace: "default" }),
    });
    const r = await call("POST", move(PID_A), {
      as: "hcd-admin",
      body: { namespace: "hcd" },
    });
    expect(r.status).toBe(404);
    expect(await storage.getAssignment(scope, PID_A)).toBe("default");
  });

  it("should refuse a target the caller does not administer", async () => {
    const { call, addNamespace } = await makeApp();
    await addNamespace("t1", "team-a");
    await addNamespace("t1", "secret");
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "team-a-admin",
      body: obs({ namespace: "team-a" }),
    });
    const r = await call("POST", move(PID_A), {
      as: "team-a-admin",
      body: { namespace: "secret" },
    });
    expect(r.status).toBe(404);
    expect(await r.text()).not.toContain("secret");
  });
});

describe("aliases", () => {
  const ALIASES = "/v1/admin/aliases";

  it("should add an alias with admin on the canonical's namespace", async () => {
    const { call } = await makeApp();
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs(),
    });
    const r = await call("PUT", ALIASES, {
      as: "admin",
      body: { aliasId: PID_B, canonicalId: PID_A },
    });
    expect(r.status).toBe(201);
    const list = await body(await call("GET", ALIASES, { as: "admin" }));
    expect(list.aliases).toHaveLength(1);
    const read = await call("GET", `/v1/projects/${PID_B}/stats`, {
      as: "alice",
    });
    expect((await body(read)).total).toBe(1);
  });

  it("should 404 an alias by a non-admin of the canonical's namespace", async () => {
    const { call } = await makeApp();
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs(),
    });
    const r = await call("PUT", ALIASES, {
      as: "hcd-admin",
      body: { aliasId: PID_B, canonicalId: PID_A },
    });
    expect(r.status).toBe(404);
  });

  it("should refuse an alias chain", async () => {
    const { call } = await makeApp();
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs(),
    });
    await call("PUT", ALIASES, {
      as: "admin",
      body: { aliasId: PID_B, canonicalId: PID_A },
    });
    const chain = await call("PUT", ALIASES, {
      as: "admin",
      body: { aliasId: PID_C, canonicalId: PID_B },
    });
    expect(chain.status).toBe(409);
    expect((await body(chain)).error).toBe("ALIAS_CONFLICT");
  });

  it("should refuse an alias onto a rule-reserved id without naming the namespace", async () => {
    const { call, setRules } = await makeApp();
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "team-a-admin",
      body: obs({ namespace: "default" }),
    });
    await setRules("secret", { projectIds: [PID_B] });
    // team-a-admin cannot admin `default` either: grant it via a PID_A in team-a.
    await setRules("team-a", { projectIds: [PID_C] });
    await call("POST", `/v1/projects/${PID_C}/observations`, {
      as: "team-a-admin",
      body: obs(),
    });
    const r = await call("PUT", ALIASES, {
      as: "team-a-admin",
      body: { aliasId: PID_B, canonicalId: PID_C },
    });
    expect(r.status).toBe(409);
    expect(await r.text()).not.toContain("secret");
  });
});

describe("audit", () => {
  it("should show only entries of namespaces the caller administers", async () => {
    const { call } = await makeApp();
    await call("PUT", `${NS}/hcd`, { as: "admin" });
    await call("PUT", `${NS}/secret`, { as: "admin" });
    const own = await body(
      await call("GET", "/v1/admin/audit", { as: "hcd-admin" }),
    );
    expect(own.entries.map((e: { action: string }) => e.action)).toEqual([
      "namespace.create",
    ]);
    expect(JSON.stringify(own)).not.toContain("secret");
    expect((await call("GET", "/v1/admin/audit", { as: "alice" })).status).toBe(
      403,
    );
  });
});
