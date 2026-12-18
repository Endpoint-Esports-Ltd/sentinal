import { describe, it, expect } from "bun:test";
import { DEFAULT_TENANT_CLAIM, loginServers, oidcFor } from "./login-config.js";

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
