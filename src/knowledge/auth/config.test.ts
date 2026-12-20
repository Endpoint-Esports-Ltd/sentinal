import { describe, expect, it } from "bun:test";
import { DEFAULT_CLAIM_MAPPING } from "./claims.js";
import { loadAuthConfig } from "./config.js";

const P = "SENTINAL_KNOWLEDGE_SERVER_";

describe("loadAuthConfig", () => {
  it("should default to AUTH=none on 127.0.0.1", () => {
    expect(loadAuthConfig({})).toEqual({ modes: ["none"], bind: "127.0.0.1" });
  });

  it("should parse a comma list of modes with tokens and oidc settings", () => {
    const c = loadAuthConfig({
      [`${P}AUTH`]: " tokens , oidc ",
      [`${P}BIND`]: "0.0.0.0:7317",
      [`${P}TOKENS_FILE`]: "/etc/sentinal/tokens.json",
      [`${P}OIDC_ISSUER`]: "https://idp.example.test",
      [`${P}OIDC_AUDIENCE`]: "knowledge-api",
      [`${P}OIDC_TENANT_CLAIM`]: "org_id",
      [`${P}OIDC_SCOPES_CLAIM`]: "permissions",
      [`${P}OIDC_ROLES_CLAIM`]: "roles",
      [`${P}OIDC_NAMESPACES_CLAIM`]: "knowledge_namespaces",
      [`${P}OIDC_PROJECTS_CLAIM`]: "knowledge_projects",
      [`${P}OIDC_INTROSPECTION_CLIENT_ID`]: "cid",
      [`${P}OIDC_INTROSPECTION_CLIENT_SECRET`]: "csecret",
      [`${P}OIDC_CLOCK_SKEW_SECONDS`]: "30",
      [`${P}OIDC_JWKS_TTL_SECONDS`]: "120",
      [`${P}OIDC_INTROSPECTION_TTL_SECONDS`]: "15",
    });
    expect(c.modes).toEqual(["tokens", "oidc"]);
    expect(c.bind).toBe("0.0.0.0:7317");
    expect(c.tokensFile).toBe("/etc/sentinal/tokens.json");
    expect(c.oidc).toEqual({
      issuer: "https://idp.example.test",
      audience: "knowledge-api",
      clientId: "cid",
      clientSecret: "csecret",
      clockSkewSec: 30,
      jwksTtlMs: 120_000,
      introspectionTtlMs: 15_000,
      mapping: {
        ...DEFAULT_CLAIM_MAPPING,
        tenantClaim: "org_id",
        scopesClaim: "permissions",
        rolesClaim: "roles",
        namespacesClaim: "knowledge_namespaces",
        projectsClaim: "knowledge_projects",
      },
    });
  });

  it("should keep the Zitadel claim defaults when no overrides are given", () => {
    const c = loadAuthConfig({
      [`${P}AUTH`]: "oidc",
      [`${P}OIDC_ISSUER`]: "https://idp.example.test",
      [`${P}OIDC_AUDIENCE`]: "api",
    });
    expect(c.oidc?.mapping).toEqual(DEFAULT_CLAIM_MAPPING);
  });

  it("should disable role mapping when the roles claim is set to an empty string", () => {
    const c = loadAuthConfig({
      [`${P}AUTH`]: "oidc",
      [`${P}OIDC_ISSUER`]: "https://idp.example.test",
      [`${P}OIDC_AUDIENCE`]: "api",
      [`${P}OIDC_ROLES_CLAIM`]: "",
    });
    expect(c.oidc?.mapping.rolesClaim).toBeUndefined();
  });

  it("should parse OIDC_ISSUER_ALIASES as a trimmed comma list", () => {
    const c = loadAuthConfig({
      [`${P}AUTH`]: "oidc",
      [`${P}OIDC_ISSUER`]: "https://accounts.example.test",
      [`${P}OIDC_AUDIENCE`]: "api",
      [`${P}OIDC_ISSUER_ALIASES`]: " accounts.example.test , https://alt.test ",
    });
    expect(c.oidc?.issuerAliases).toEqual([
      "accounts.example.test",
      "https://alt.test",
    ]);
    const none = loadAuthConfig({
      [`${P}AUTH`]: "oidc",
      [`${P}OIDC_ISSUER`]: "https://accounts.example.test",
      [`${P}OIDC_AUDIENCE`]: "api",
    });
    expect(none.oidc?.issuerAliases).toBeUndefined();
  });

  const bad: [string, Record<string, string>, RegExp][] = [
    ["an unknown mode", { [`${P}AUTH`]: "none,ldap" }, /ldap/],
    ["an empty mode list", { [`${P}AUTH`]: " , " }, /AUTH/],
    ["tokens without a file", { [`${P}AUTH`]: "tokens" }, /TOKENS_FILE/],
    [
      "oidc without an issuer",
      { [`${P}AUTH`]: "oidc", [`${P}OIDC_AUDIENCE`]: "a" },
      /OIDC_ISSUER/,
    ],
    [
      "oidc without an audience",
      { [`${P}AUTH`]: "oidc", [`${P}OIDC_ISSUER`]: "https://i.test" },
      /OIDC_AUDIENCE/,
    ],
    [
      "a client id without a secret",
      {
        [`${P}AUTH`]: "oidc",
        [`${P}OIDC_ISSUER`]: "https://i.test",
        [`${P}OIDC_AUDIENCE`]: "a",
        [`${P}OIDC_INTROSPECTION_CLIENT_ID`]: "cid",
      },
      /CLIENT_SECRET/,
    ],
    [
      "a non-numeric skew",
      {
        [`${P}AUTH`]: "oidc",
        [`${P}OIDC_ISSUER`]: "https://i.test",
        [`${P}OIDC_AUDIENCE`]: "a",
        [`${P}OIDC_CLOCK_SKEW_SECONDS`]: "lots",
      },
      /CLOCK_SKEW/,
    ],
    ...["a,,b", "a,", " , "].map(
      (v): [string, Record<string, string>, RegExp] => [
        `an empty issuer alias in ${JSON.stringify(v)}`,
        {
          [`${P}AUTH`]: "oidc",
          [`${P}OIDC_ISSUER`]: "https://i.test",
          [`${P}OIDC_AUDIENCE`]: "a",
          [`${P}OIDC_ISSUER_ALIASES`]: v,
        },
        /OIDC_ISSUER_ALIASES/,
      ],
    ),
  ];
  for (const [name, env, re] of bad) {
    it(`should reject ${name}`, () => {
      expect(() => loadAuthConfig(env)).toThrow(re);
    });
  }

  it("should never echo the client secret in an error", () => {
    try {
      loadAuthConfig({
        [`${P}AUTH`]: "oidc",
        [`${P}OIDC_ISSUER`]: "https://i.test",
        [`${P}OIDC_INTROSPECTION_CLIENT_SECRET`]: "csecret-value",
      });
      throw new Error("expected a throw");
    } catch (e) {
      expect(String(e)).not.toContain("csecret-value");
    }
  });
});
