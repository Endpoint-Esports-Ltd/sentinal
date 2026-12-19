import { describe, it, expect } from "bun:test";
import {
  DEFAULT_TENANT_CLAIM,
  endpointAllowed,
  loginServers,
  oidcFor,
} from "./login-config.js";

const file = (servers: unknown[]) => JSON.stringify({ servers });
const deps = (raw: string | null, env: Record<string, string> = {}) => ({
  env: { SENTINAL_HOME: "/h", ...env },
  readFile: (p: string) => (p === "/h/knowledge.json" ? raw : null),
  homedir: () => "/home",
});

describe("oidcFor", () => {
  it("should read a login server's oidc block with defaults", () => {
    const d = deps(
      file([
        {
          name: "team",
          url: "https://k.example",
          login: true,
          oidc: { issuer: "https://id.example/", clientId: "cli" },
        },
      ]),
    );
    expect(oidcFor(d, "team")).toEqual({
      ok: true,
      oidc: {
        issuer: "https://id.example",
        clientId: "cli",
        scope: "openid offline_access",
        tenantClaim: DEFAULT_TENANT_CLAIM,
        endpointHosts: [],
      },
    });
  });

  it("should refuse a missing block, a non-login server and a plain-http issuer", () => {
    const d = deps(
      file([
        { name: "a", url: "https://k.example", login: true },
        { name: "b", url: "https://k.example", token: "t" },
        {
          name: "c",
          url: "https://k.example",
          login: true,
          oidc: { issuer: "http://id.example", clientId: "x" },
        },
      ]),
    );
    expect(oidcFor(d, "a")).toMatchObject({ ok: false });
    expect(oidcFor(d, "b")).toMatchObject({ ok: false });
    expect(oidcFor(d, "c")).toMatchObject({ ok: false });
    expect(oidcFor(d, "zzz")).toMatchObject({ ok: false });
    expect(oidcFor(deps(null), "a")).toMatchObject({ ok: false });
  });

  it("should allow a loopback http issuer (tests, local IdPs)", () => {
    const d = deps(
      file([
        {
          name: "a",
          url: "http://127.0.0.1:1",
          login: true,
          oidc: {
            issuer: "http://127.0.0.1:5556",
            clientId: "x",
            scope: "openid",
            audience: "sentinal",
            tenantClaim: "tid",
          },
        },
      ]),
    );
    expect(oidcFor(d, "a")).toMatchObject({
      ok: true,
      oidc: { scope: "openid", audience: "sentinal", tenantClaim: "tid" },
    });
  });

  it("should honour SENTINAL_KNOWLEDGE_CONFIG", () => {
    const d = {
      env: { SENTINAL_KNOWLEDGE_CONFIG: "/c.json" },
      readFile: (p: string) =>
        p === "/c.json"
          ? file([
              {
                name: "a",
                url: "https://k.example",
                login: true,
                oidc: { issuer: "https://id.example", clientId: "x" },
              },
            ])
          : null,
      homedir: () => "/home",
    };
    expect(oidcFor(d, "a").ok).toBe(true);
  });
});

describe("loginServers", () => {
  it("should list the login servers' names", () => {
    const d = deps(
      file([
        { name: "a", url: "https://k.example", login: true },
        { name: "b", url: "https://k.example", token: "t" },
        { name: "c", url: "https://k.example", login: true },
      ]),
    );
    expect(loginServers(d)).toEqual(["a", "c"]);
  });
});

const withHosts = (endpointHosts: unknown) =>
  deps(
    file([
      {
        name: "team",
        url: "https://k.example",
        login: true,
        oidc: { issuer: "https://id.example", clientId: "cli", endpointHosts },
      },
    ]),
  );

describe("oidc.endpointHosts", () => {
  it("should normalize hosts: lowercase, default port dropped, deduped", () => {
    const r = oidcFor(
      withHosts([
        "OAuth2.Example:443",
        "oauth2.example",
        "tokens.example:8443",
      ]),
      "team",
    );
    expect(r.ok && r.oidc.endpointHosts).toEqual([
      "oauth2.example",
      "tokens.example:8443",
    ]);
  });

  it("should refuse anything but a bare host with an optional port, without throwing", () => {
    for (const bad of [
      "https://x.example",
      "*.x.example",
      "x.example/path",
      "user@x.example",
      "x.example:99999",
      "[::1]",
      "tokens.example.",
      "a..example",
      "",
      42,
    ]) {
      const r = oidcFor(withHosts([bad]), "team");
      expect(r.ok).toBe(false);
      expect(r.ok ? "" : r.error).toContain("endpointHosts");
    }
    expect(oidcFor(withHosts("x.example"), "team").ok).toBe(false);
  });
});

describe("endpointAllowed", () => {
  const issuer = "https://id.example";
  it("should allow the issuer's host and listed hosts over https", () => {
    expect(endpointAllowed("https://id.example/token", issuer, [])).toBe(true);
    expect(
      endpointAllowed("https://oauth2.example/token", issuer, [
        "oauth2.example",
      ]),
    ).toBe(true);
    expect(
      endpointAllowed("https://OAUTH2.example:443/t", issuer, [
        "oauth2.example",
      ]),
    ).toBe(true);
  });

  it("should refuse other hosts, other ports, http and malformed urls", () => {
    expect(endpointAllowed("https://evil.example/t", issuer, [])).toBe(false);
    expect(
      endpointAllowed("https://oauth2.example:8443/t", issuer, [
        "oauth2.example",
      ]),
    ).toBe(false);
    expect(
      endpointAllowed("http://oauth2.example/t", issuer, ["oauth2.example"]),
    ).toBe(false);
    expect(endpointAllowed("not a url", issuer, ["oauth2.example"])).toBe(
      false,
    );
    expect(
      endpointAllowed("http://127.0.0.1:9/t", "http://127.0.0.1:9", []),
    ).toBe(true);
  });
});
