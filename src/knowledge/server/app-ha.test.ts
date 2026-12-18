import { describe, expect, it } from "bun:test";
import { PID_A, body, makeApp, obs } from "./testing/app-fixture.js";

const P = `/v1/projects/${PID_A}`;

function wal(o: { lsn?: string; recovery?: boolean; replay?: string }) {
  return {
    currentLsn: async () => o.lsn ?? "0/10",
    inRecovery: async () => o.recovery ?? false,
    replayLsn: async () => o.replay ?? null,
  };
}

describe("per-principal rate limit", () => {
  it("should answer 429 with retry-after once the bucket is empty", async () => {
    const { call } = await makeApp({ ratePerMin: 2 });
    expect((await call("GET", `${P}/stats`, { as: "alice" })).status).toBe(404);
    await call("GET", `${P}/stats`, { as: "alice" });
    const r = await call("GET", `${P}/stats`, { as: "alice" });
    expect(r.status).toBe(429);
    expect((await body(r)).error).toBe("RATE_LIMITED");
    expect(Number(r.headers.get("retry-after"))).toBeGreaterThan(0);
    expect((await call("GET", `${P}/stats`, { as: "bob" })).status).toBe(404);
  });

  it("should never limit public routes", async () => {
    const { call } = await makeApp({ ratePerMin: 1 });
    for (let i = 0; i < 3; i++) {
      expect((await call("GET", "/healthz")).status).toBe(200);
    }
  });
});

describe("auth-failure throttle", () => {
  it("should block an address before authenticate after repeated failures", async () => {
    const { call } = await makeApp({ authFailPerMin: 2 });
    const from = (as: string, ip: string) =>
      call("GET", `${P}/stats`, { as, ip });
    expect((await from("nobody", "10.0.0.1")).status).toBe(401);
    expect((await from("nobody", "10.0.0.1")).status).toBe(401);
    // Even a valid token from that address waits now.
    const blocked = await from("alice", "10.0.0.1");
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).not.toBeNull();
    expect((await from("alice", "10.0.0.2")).status).toBe(404);
  });
});

describe("commit LSN", () => {
  it("should return the commit LSN on writes when WAL access exists", async () => {
    const { call } = await makeApp({ wal: wal({ lsn: "1/A0" }) });
    const r = await call("POST", `${P}/observations`, {
      as: "alice",
      body: obs(),
    });
    expect(r.status).toBe(201);
    expect(r.headers.get("x-sentinal-lsn")).toBe("1/A0");
    const b = await body(r);
    expect(b.lsn).toBe("1/A0");
    const del = await call("DELETE", `${P}/observations/${b.id}`, {
      as: "alice",
    });
    expect(del.status).toBe(204);
    expect(del.headers.get("x-sentinal-lsn")).toBe("1/A0");
  });

  it("should omit the LSN without WAL access", async () => {
    const { call } = await makeApp();
    const r = await call("POST", `${P}/observations`, {
      as: "alice",
      body: obs(),
    });
    expect(r.headers.get("x-sentinal-lsn")).toBeNull();
    expect((await body(r)).lsn).toBeUndefined();
  });
});

describe("x-sentinal-min-lsn read gate", () => {
  const gated = async (w: ReturnType<typeof wal>, min: string) => {
    const { call } = await makeApp({ wal: w, lsnWaitMs: 20 });
    await call("POST", `${P}/observations`, { as: "alice", body: obs() });
    return call("GET", `${P}/stats`, {
      as: "alice",
      headers: { "x-sentinal-min-lsn": min },
    });
  };

  it("should pass on a primary", async () => {
    expect((await gated(wal({ recovery: false }), "FF/0")).status).toBe(200);
  });

  it("should pass once a standby replayed the LSN", async () => {
    const w = wal({ recovery: true, replay: "0/10" });
    expect((await gated(w, "0/10")).status).toBe(200);
  });

  it("should answer 503 NOT_CAUGHT_UP when the standby lags", async () => {
    const r = await gated(wal({ recovery: true, replay: "0/5" }), "0/10");
    expect(r.status).toBe(503);
    expect((await body(r)).error).toBe("NOT_CAUGHT_UP");
  });

  it("should reject a malformed LSN", async () => {
    const r = await gated(wal({}), "nope");
    expect(r.status).toBe(400);
  });
});
