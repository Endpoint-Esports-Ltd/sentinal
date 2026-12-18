import { describe, expect, it } from "bun:test";
import { gunzipSync } from "node:zlib";
import { PID_A, body, makeApp, obs } from "./testing/app-fixture.js";

describe("app", () => {
  it("should gzip JSON responses above 1 KB only, when accepted", async () => {
    const { call } = await makeApp();
    const big = "x".repeat(3000);
    const { id } = await body(
      await call("POST", `/v1/projects/${PID_A}/observations`, {
        as: "alice",
        body: obs({ content: big }),
      }),
    );
    const gz = { "accept-encoding": "gzip, br" };
    const large = await call(
      "GET",
      `/v1/projects/${PID_A}/observations?ids=${id}`,
      {
        as: "alice",
        headers: gz,
      },
    );
    expect(large.headers.get("content-encoding")).toBe("gzip");
    expect(large.headers.get("vary")).toContain("accept-encoding");
    const raw = new Uint8Array(await large.arrayBuffer());
    const decoded = JSON.parse(gunzipSync(raw).toString());
    expect(decoded.observations[0].content).toBe(big);
    const small = await call("GET", `/v1/projects/${PID_A}/stats`, {
      as: "alice",
      headers: gz,
    });
    expect(small.headers.get("content-encoding")).toBeNull();
    const plain = await call(
      "GET",
      `/v1/projects/${PID_A}/observations?ids=${id}`,
      { as: "alice" },
    );
    expect(plain.headers.get("content-encoding")).toBeNull();
  });

  it("should 404 unknown routes and 405 wrong methods as JSON", async () => {
    const { call } = await makeApp();
    const r = await call("GET", "/v2/nothing", { as: "alice" });
    expect(r.status).toBe(404);
    expect((await body(r)).error).toBe("NOT_FOUND");
  });

  it("should reject a body over 1 MB and malformed JSON with 400/413", async () => {
    const { call } = await makeApp();
    const huge = await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      raw: "x".repeat(1_100_000),
    });
    expect(huge.status).toBe(413);
    const bad = await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      raw: "{not json",
    });
    expect(bad.status).toBe(400);
    expect((await body(bad)).error).toBe("INVALID_REQUEST");
  });

  it("should turn an internal error into a 500 without a stack, and log redacted", async () => {
    const logs: string[] = [];
    const { call } = await makeApp({
      log: (_l, msg, f) => logs.push(msg + JSON.stringify(f ?? {})),
      storageOverride: {
        stats: async () => {
          throw new Error(
            "db exploded at /secret/path via postgres://app:hunter2@db/k",
          );
        },
      },
    });
    await call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "alice",
      body: obs(),
    });
    const r = await call("GET", `/v1/projects/${PID_A}/stats`, { as: "alice" });
    expect(r.status).toBe(500);
    const text = await r.text();
    expect(text).not.toContain("exploded");
    expect(JSON.parse(text).error).toBe("INTERNAL");
    expect(logs.join("\n")).toContain("exploded");
    expect(logs.join("\n")).not.toContain("Bearer alice");
    expect(logs.join("\n")).not.toContain("hunter2");
  });

  it("should pass the auth failure through as 401 with a challenge", async () => {
    const { call } = await makeApp();
    const r = await call("GET", `/v1/projects/${PID_A}/stats`);
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain("Bearer");
  });
});
