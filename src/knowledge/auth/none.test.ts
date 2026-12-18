import { describe, expect, it } from "bun:test";
import {
  createNoneAuthenticator,
  isLoopbackAddress,
  isLoopbackBind,
} from "./none.js";
import { isAuthFailure } from "./principal.js";

describe("isLoopbackBind", () => {
  const yes = [
    "127.0.0.1:8080",
    "127.1.2.3:1",
    "127.0.0.1",
    "localhost:7317",
    "LOCALHOST",
    "[::1]:80",
    "::1",
    "unix:/tmp/knowledge.sock",
    "/var/run/knowledge.sock",
  ];
  const no = [
    "0.0.0.0:8080",
    "[::]:80",
    "::",
    "192.168.1.5:80",
    "10.0.0.1",
    "example.com:80",
    "localhost.evil.test:80",
    "127.0.0.1.nip.io:80",
    "",
    "128.0.0.1:80",
  ];
  for (const b of yes)
    it(`should accept ${JSON.stringify(b)}`, () =>
      expect(isLoopbackBind(b)).toBe(true));
  for (const b of no)
    it(`should refuse ${JSON.stringify(b)}`, () =>
      expect(isLoopbackBind(b)).toBe(false));
});

describe("isLoopbackAddress", () => {
  it("should accept IPv4-mapped loopback and refuse mapped public addresses", () => {
    expect(isLoopbackAddress("::ffff:127.0.0.1")).toBe(true);
    expect(isLoopbackAddress("::ffff:8.8.8.8")).toBe(false);
    expect(isLoopbackAddress("0:0:0:0:0:0:0:1")).toBe(true);
    expect(isLoopbackAddress("127.0.0.256")).toBe(false);
  });
});

describe("createNoneAuthenticator", () => {
  it("should refuse construction on a non-loopback bind", () => {
    expect(() => createNoneAuthenticator({ bind: "0.0.0.0:8080" })).toThrow(
      /loopback/,
    );
  });

  it("should yield the local principal for a plain loopback request", () => {
    const auth = createNoneAuthenticator({ bind: "127.0.0.1:7317" });
    const r = auth.authenticate(new Request("http://127.0.0.1/v1/meta"));
    expect(isAuthFailure(r)).toBe(false);
    if (!isAuthFailure(r))
      expect(r).toMatchObject({ tenantId: "default", via: "none" });
  });

  it("should refuse a request whose peer is not loopback", () => {
    const auth = createNoneAuthenticator({ bind: "127.0.0.1:7317" });
    const r = auth.authenticate(new Request("http://x/"), {
      remoteAddress: "10.1.2.3",
    });
    expect(isAuthFailure(r)).toBe(true);
    const ok = auth.authenticate(new Request("http://x/"), {
      remoteAddress: "::ffff:127.0.0.1",
    });
    expect(isAuthFailure(ok)).toBe(false);
  });

  for (const header of ["forwarded", "x-forwarded-for", "x-real-ip"]) {
    it(`should refuse a proxied request carrying ${header}`, () => {
      const auth = createNoneAuthenticator({ bind: "127.0.0.1:7317" });
      const r = auth.authenticate(
        new Request("http://x/", { headers: { [header]: "1.2.3.4" } }),
      );
      expect(r).toMatchObject({
        ok: false,
        status: 401,
        error: "invalid_request",
      });
    });
  }
});
