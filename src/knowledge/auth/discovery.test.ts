import { describe, expect, it } from "bun:test";
import {
  createDiscovery,
  discoverOidc,
  requireSecureUrl,
} from "./discovery.js";

const ISS = "https://idp.example.test";

function fakeFetch(
  body: unknown,
  calls: { url: string; init?: RequestInit }[] = [],
  status = 200,
) {
  return (async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
}

const META = {
  issuer: ISS,
  jwks_uri: `${ISS}/oauth/v2/keys`,
  introspection_endpoint: `${ISS}/oauth/v2/introspect`,
};

describe("requireSecureUrl", () => {
  it("should accept https and loopback http", () => {
    expect(requireSecureUrl("https://idp.test/x", "jwks_uri").href).toBe(
      "https://idp.test/x",
    );
    expect(() =>
      requireSecureUrl("http://127.0.0.1:9/x", "jwks_uri"),
    ).not.toThrow();
    expect(() =>
      requireSecureUrl("http://localhost:9/x", "jwks_uri"),
    ).not.toThrow();
  });

  it("should refuse plain http to a remote host and non-http schemes", () => {
    expect(() => requireSecureUrl("http://idp.test/x", "jwks_uri")).toThrow(
      /jwks_uri/,
    );
    expect(() => requireSecureUrl("file:///etc/passwd", "jwks_uri")).toThrow();
    expect(() => requireSecureUrl("not a url", "issuer")).toThrow();
  });
});

describe("discoverOidc", () => {
  it("should fetch the well-known document without following redirects", async () => {
    const calls: { url: string; init?: RequestInit }[] = [];
    const meta = await discoverOidc(ISS + "/", fakeFetch(META, calls));
    expect(meta).toEqual(META);
    expect(calls[0]!.url).toBe(`${ISS}/.well-known/openid-configuration`);
    expect(calls[0]!.init?.redirect).toBe("error");
  });

  it("should reject an issuer mismatch", async () => {
    await expect(
      discoverOidc(ISS, fakeFetch({ ...META, issuer: "https://evil.test" })),
    ).rejects.toThrow(/issuer/);
  });

  it("should reject a plain-http jwks_uri or introspection endpoint", async () => {
    await expect(
      discoverOidc(
        ISS,
        fakeFetch({ ...META, jwks_uri: "http://idp.example.test/keys" }),
      ),
    ).rejects.toThrow(/jwks_uri/);
    await expect(
      discoverOidc(
        ISS,
        fakeFetch({
          ...META,
          introspection_endpoint: "http://idp.example.test/i",
        }),
      ),
    ).rejects.toThrow(/introspection_endpoint/);
  });

  it("should reject a missing jwks_uri and non-200 responses", async () => {
    await expect(
      discoverOidc(ISS, fakeFetch({ issuer: ISS })),
    ).rejects.toThrow();
    await expect(discoverOidc(ISS, fakeFetch(META, [], 500))).rejects.toThrow();
  });
});

describe("createDiscovery", () => {
  it("should cache within the TTL and single-flight concurrent callers", async () => {
    const calls: { url: string }[] = [];
    let t = 0;
    const d = createDiscovery({
      issuer: ISS,
      fetch: fakeFetch(META, calls),
      now: () => t,
      ttlMs: 1000,
    });
    await Promise.all([d.get(), d.get(), d.get()]);
    expect(calls).toHaveLength(1);
    t = 999;
    await d.get();
    expect(calls).toHaveLength(1);
    t = 1001;
    await d.get();
    expect(calls).toHaveLength(2);
  });

  it("should not refetch during the failure cooldown when nothing was ever loaded", async () => {
    let calls = 0;
    let t = 0;
    const f = (async () => {
      calls++;
      throw new Error("down");
    }) as unknown as typeof fetch;
    const d = createDiscovery({
      issuer: ISS,
      fetch: f,
      now: () => t,
      failureCooldownMs: 5000,
    });
    for (let i = 0; i < 5; i++) await expect(d.get()).rejects.toThrow();
    expect(calls).toBe(1);
    t = 5001;
    await expect(d.get()).rejects.toThrow();
    expect(calls).toBe(2);
  });

  it("should serve the stale document when a refresh fails", async () => {
    let fail = false;
    let t = 0;
    const f = (async () => {
      if (fail) throw new Error("down");
      return new Response(JSON.stringify(META));
    }) as unknown as typeof fetch;
    const d = createDiscovery({
      issuer: ISS,
      fetch: f,
      now: () => t,
      ttlMs: 10,
    });
    await d.get();
    fail = true;
    t = 100;
    expect(await d.get()).toEqual(META);
  });
});
