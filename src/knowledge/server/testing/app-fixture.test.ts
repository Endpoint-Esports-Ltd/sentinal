import { describe, expect, it } from "bun:test";
import { PID_A, makeApp, principal } from "./app-fixture.js";

describe("app fixture", () => {
  it("should authenticate by bearer name and reject unknown callers", async () => {
    const { call } = await makeApp();
    expect((await call("GET", "/v1/meta", { as: "alice" })).status).toBe(200);
    expect((await call("GET", "/v1/meta", { as: "nobody" })).status).toBe(401);
    expect((await call("GET", "/v1/meta")).status).toBe(401);
  });

  it("should build principals with defaults", () => {
    const p = principal("x");
    expect(p.tenantId).toBe("t1");
    expect(p.subject).toBe("x");
    expect(PID_A).toMatch(/^pid1_/);
  });
});
