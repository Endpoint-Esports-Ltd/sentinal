import { describe, expect, it } from "bun:test";
import { createJwksCache } from "./jwks.js";
import type { Jwk } from "./jws.js";

const K1: Jwk = {
  kty: "OKP",
  crv: "Ed25519",
  x: "AAAA",
  kid: "k1",
  use: "sig",
};
const K2: Jwk = { kty: "OKP", crv: "Ed25519", x: "BBBB", kid: "k2" };
const ENC: Jwk = { kty: "RSA", n: "AQAB", e: "AQAB", kid: "enc", use: "enc" };

function server(initial: Jwk[]) {
  const s = {
    keys: initial,
    calls: 0,
    down: false,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      s.calls++;
      if (init?.redirect !== "error")
        throw new Error("redirects must be refused");
      if (s.down) throw new Error("down");
      return new Response(
        JSON.stringify({ keys: [...s.keys, { bogus: true }] }),
      );
    }) as unknown as typeof fetch,
  };
  return s;
}

describe("createJwksCache", () => {
  it("should return keys by kid and drop non-signing and malformed entries", async () => {
    const s = server([K1, ENC]);
    const c = createJwksCache({
      jwksUri: "https://idp.test/keys",
      fetch: s.fetch,
      now: () => 0,
    });
    expect(await c.getKeys({ kid: "k1" })).toEqual([K1]);
    expect(await c.getKeys({ kid: "enc" })).toEqual([]);
    expect(await c.getKeys({})).toEqual([K1]);
  });

  it("should pick up a rotated key on an unknown kid after the cooldown", async () => {
    const s = server([K1]);
    let t = 0;
    const c = createJwksCache({
      jwksUri: "https://idp.test/keys",
      fetch: s.fetch,
      now: () => t,
      cooldownMs: 30_000,
    });
    await c.getKeys({ kid: "k1" });
    s.keys = [K1, K2];
    t = 31_000;
    expect(await c.getKeys({ kid: "k2" })).toEqual([K2]);
    expect(s.calls).toBe(2);
  });

  it("should refetch at most once per cooldown for bogus kids", async () => {
    const s = server([K1]);
    let t = 0;
    const c = createJwksCache({
      jwksUri: "https://idp.test/keys",
      fetch: s.fetch,
      now: () => t,
      cooldownMs: 30_000,
    });
    await c.getKeys({ kid: "k1" });
    t = 40_000;
    await Promise.all(
      Array.from({ length: 20 }, (_, i) => c.getKeys({ kid: `bogus-${i}` })),
    );
    for (let i = 0; i < 20; i++) await c.getKeys({ kid: `again-${i}` });
    expect(s.calls).toBe(2);
  });

  it("should refresh after the TTL and serve stale keys if the refresh fails", async () => {
    const s = server([K1]);
    let t = 0;
    const c = createJwksCache({
      jwksUri: "https://idp.test/keys",
      fetch: s.fetch,
      now: () => t,
      ttlMs: 1000,
    });
    await c.getKeys({ kid: "k1" });
    s.down = true;
    t = 2000;
    expect(await c.getKeys({ kid: "k1" })).toEqual([K1]);
  });

  it("should not refetch within the cooldown after an initial failure", async () => {
    const s = server([K1]);
    s.down = true;
    let t = 0;
    const c = createJwksCache({
      jwksUri: "https://idp.test/keys",
      fetch: s.fetch,
      now: () => t,
      cooldownMs: 30_000,
    });
    for (let i = 0; i < 5; i++)
      await expect(c.getKeys({ kid: "k1" })).rejects.toThrow();
    expect(s.calls).toBe(1);
    s.down = false;
    t = 30_001;
    expect(await c.getKeys({ kid: "k1" })).toEqual([K1]);
    expect(s.calls).toBe(2);
  });

  it("should throw (key source unavailable) when no keys were ever fetched", async () => {
    const s = server([K1]);
    s.down = true;
    const c = createJwksCache({
      jwksUri: "https://idp.test/keys",
      fetch: s.fetch,
      now: () => 0,
    });
    await expect(c.getKeys({ kid: "k1" })).rejects.toThrow();
  });

  it("should resolve the jwks uri lazily and refuse insecure ones", async () => {
    const s = server([K1]);
    const c = createJwksCache({
      jwksUri: async () => "http://idp.test/keys",
      fetch: s.fetch,
    });
    await expect(c.getKeys({ kid: "k1" })).rejects.toThrow();
    expect(s.calls).toBe(0);
  });
});
