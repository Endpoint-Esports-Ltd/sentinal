import { describe, expect, it } from "bun:test";
import { PID_A, makeApp, obs } from "../testing/app-fixture.js";

const P = `/v1/projects/${PID_A}`;

async function scrape(
  call: Awaited<ReturnType<typeof makeApp>>["call"],
  ip = "127.0.0.1",
) {
  return call("GET", "/metrics", { ip });
}

describe("/metrics access", () => {
  it("should serve loopback peers only by default, without auth", async () => {
    const { call } = await makeApp();
    const r = await scrape(call);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toContain("text/plain");
    expect((await scrape(call, "::1")).status).toBe(200);
    expect((await scrape(call, "::ffff:127.0.0.1")).status).toBe(200);
    expect((await scrape(call, "10.0.0.5")).status).toBe(404);
    expect((await call("GET", "/metrics")).status).toBe(404);
  });

  it("should honour METRICS=public and METRICS=off", async () => {
    const pub = await makeApp({ metricsMode: "public" });
    expect((await scrape(pub.call, "10.0.0.5")).status).toBe(200);
    const off = await makeApp({ metricsMode: "off" });
    expect((await scrape(off.call)).status).toBe(404);
  });
});

describe("/metrics content", () => {
  it("should count requests by route template and time search stages", async () => {
    const { call, setEmbedderReady, drain } = await makeApp();
    setEmbedderReady(true);
    await call("POST", `${P}/observations`, {
      as: "alice",
      body: obs({ title: "metrics probe secret-title" }),
    });
    await drain();
    for (let i = 0; i < 2; i++) {
      await call("POST", `${P}/search`, {
        as: "alice",
        body: { query: "metrics probe confidential words" },
      });
    }
    const text = await (await scrape(call)).text();
    expect(text).toContain(
      'sentinal_http_requests_total{route="/v1/projects/{pid}/search",method="POST",status="200"} 2',
    );
    expect(text).toMatch(
      /sentinal_search_stage_seconds_count\{stage="db",plan="exact"\} 1/,
    );
    expect(text).toMatch(
      /sentinal_search_stage_seconds_count\{stage="embed",plan="exact"\} 1/,
    );
    expect(text).toMatch(
      /sentinal_search_stage_seconds_count\{stage="rank",plan="exact"\} 1/,
    );
    expect(text).toMatch(
      /sentinal_search_stage_seconds_count\{stage="serialize",plan="any"\} 2/,
    );
    expect(text).toContain('sentinal_result_cache_total{result="miss"} 1');
    expect(text).toContain('sentinal_result_cache_total{result="hit"} 1');
    // Never ids, subjects or query/content text.
    for (const leak of [PID_A, "alice", "confidential", "secret-title"]) {
      expect(text).not.toContain(leak);
    }
  });

  it("should label unknown paths without echoing them", async () => {
    const { call } = await makeApp();
    await call("GET", "/v1/nothing/pid1_" + "f".repeat(64), { as: "alice" });
    const text = await (await scrape(call)).text();
    expect(text).toContain('route="unmatched"');
    expect(text).not.toContain("f".repeat(64));
  });
});
