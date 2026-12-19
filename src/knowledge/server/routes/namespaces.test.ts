import { describe, expect, it } from "bun:test";
import { PID_A, PID_B, PID_C, body, makeApp } from "../testing/app-fixture.js";

async function fixture() {
  const f = await makeApp();
  for (const ns of ["team-a", "team-b", "hcd", "secret"]) {
    await f.addNamespace("t1", ns);
  }
  await f.addNamespace("t2", "elsewhere");
  const list = async (as: string, query = "") => {
    const r = await f.call("GET", `/v1/namespaces${query}`, { as });
    expect(r.status).toBe(200);
    return (await body(r)).namespaces as string[];
  };
  return { ...f, list };
}

describe("GET /v1/namespaces", () => {
  it("should default to read access and list sorted names", async () => {
    const { list } = await fixture();
    expect(await list("reader")).toEqual([
      "default",
      "hcd",
      "secret",
      "team-a",
      "team-b",
    ]);
    expect(await list("reader", "?access=write")).toEqual([]);
  });

  it("should list per access level, counting grants", async () => {
    const { list } = await fixture();
    expect(await list("grants", "?access=read")).toEqual([
      "default",
      "team-a",
      "team-b",
    ]);
    expect(await list("grants", "?access=write")).toEqual([
      "default",
      "team-a",
    ]);
    expect(await list("grants", "?access=admin")).toEqual([]);
    expect(await list("hcd-admin", "?access=admin")).toEqual(["hcd"]);
    expect(await list("hcd-admin")).toEqual(["hcd"]);
  });

  it("should list every namespace for a wildcard grant, at its level only", async () => {
    const { list } = await fixture();
    const all = ["default", "hcd", "secret", "team-a", "team-b"];
    expect(await list("wild-writer", "?access=write")).toEqual(all);
    expect(await list("wild-writer", "?access=admin")).toEqual([]);
  });

  it("should never name a namespace the caller cannot read", async () => {
    const { list } = await fixture();
    for (const access of ["read", "write", "admin"]) {
      expect(await list("grants", `?access=${access}`)).not.toContain("secret");
      expect(await list("hcd-admin", `?access=${access}`)).not.toContain(
        "secret",
      );
    }
    const t2 = await list("other-tenant");
    expect(t2).toContain("elsewhere");
    expect(t2).not.toContain("secret");
  });

  it("should apply a project-restricted token's projects", async () => {
    const { list } = await fixture();
    expect(await list("narrow", `?access=write&project=${PID_A}`)).toContain(
      "default",
    );
    expect(await list("narrow", `?access=write&project=${PID_B}`)).toEqual([]);
  });

  it("should list only namespaces the assignment endpoint accepts", async () => {
    const { list, call } = await fixture();
    const writable = await list("grants", `?access=write&project=${PID_C}`);
    expect(writable).toEqual(["default", "team-a"]);
    // A fresh project per namespace: each listed one must be accepted.
    const pids = [PID_C, "pid1_" + "d".repeat(64)];
    for (const [i, ns] of writable.entries()) {
      const r = await call("PUT", `/v1/projects/${pids[i]}/assignment`, {
        as: "grants",
        body: { namespace: ns },
      });
      expect(r.status).toBe(201);
    }
    const refused = await call("PUT", `/v1/projects/${PID_B}/assignment`, {
      as: "grants",
      body: { namespace: "team-b" },
    });
    expect(refused.status).not.toBe(201);
  });

  it("should validate the query and require authentication", async () => {
    const { call } = await fixture();
    expect(
      (await call("GET", "/v1/namespaces?access=own", { as: "alice" })).status,
    ).toBe(400);
    expect(
      (await call("GET", "/v1/namespaces?project=nope", { as: "alice" }))
        .status,
    ).toBe(400);
    expect((await call("GET", "/v1/namespaces")).status).toBe(401);
  });
});
