import { describe, it, expect } from "bun:test";
import {
  DEFAULT_TENANT_CLAIM,
  endpointAllowed,
  loginServers,
  oidcFor,
  Secret,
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
        bearer: "access_token",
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

const SECRET = "s3cr3t-value-XYZ";
const withOidc = (
  oidc: Record<string, unknown>,
  env: Record<string, string> = {},
  files: Record<string, string> = {},
) => {
  const raw = file([
    {
      name: "team",
      url: "https://k.example",
      login: true,
      oidc: { issuer: "https://id.example", clientId: "cli", ...oidc },
    },
  ]);
  return {
    env: { SENTINAL_HOME: "/h", ...env },
    readFile: (p: string) =>
      p === "/h/knowledge.json" ? raw : (files[p] ?? null),
    homedir: () => "/home",
  };
};

describe("Secret", () => {
  it("should reveal the value only through reveal()", () => {
    const s = new Secret(SECRET);
    expect(s.reveal()).toBe(SECRET);
    expect(String(s)).toBe("[redacted]");
    expect(`${s}`).toBe("[redacted]");
    expect(JSON.stringify({ s })).toBe('{"s":"[redacted]"}');
    expect(Bun.inspect(s)).not.toContain(SECRET);
    expect(Bun.inspect({ nested: { s } })).not.toContain(SECRET);
  });
});

describe("oidc.clientSecretEnv / clientSecretFile", () => {
  it("should resolve the secret from the environment, trimmed", () => {
    const r = oidcFor(
      withOidc(
        { clientSecretEnv: "GOOGLE_SECRET" },
        { GOOGLE_SECRET: ` ${SECRET}\n` },
      ),
      "team",
    );
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.oidc.clientSecret).toBeInstanceOf(Secret);
    expect(r.oidc.clientSecret!.reveal()).toBe(SECRET);
    expect(JSON.stringify(r.oidc)).not.toContain(SECRET);
    expect(Bun.inspect(r)).not.toContain(SECRET);
  });

  it("should resolve the secret from a file, trimmed", () => {
    const r = oidcFor(
      withOidc(
        { clientSecretFile: "/run/secret" },
        {},
        { "/run/secret": `${SECRET}\n` },
      ),
      "team",
    );
    expect(r.ok && r.oidc.clientSecret!.reveal()).toBe(SECRET);
    expect(JSON.stringify(r)).not.toContain(SECRET);
  });

  it("should name the variable when it is unset or empty, never a value", () => {
    for (const env of [{}, { GOOGLE_SECRET: "  " }] as Array<
      Record<string, string>
    >) {
      const r = oidcFor(
        withOidc({ clientSecretEnv: "GOOGLE_SECRET" }, env),
        "team",
      );
      expect(r).toEqual({
        ok: false,
        error: "team: oidc.clientSecretEnv GOOGLE_SECRET is not set",
      });
    }
  });

  it("should name the path when the file is missing, empty or unreadable", () => {
    const missing = oidcFor(
      withOidc({ clientSecretFile: "/run/none" }),
      "team",
    );
    expect(missing).toEqual({
      ok: false,
      error: "team: oidc.clientSecretFile /run/none is missing or empty",
    });
    const empty = oidcFor(
      withOidc({ clientSecretFile: "/run/e" }, {}, { "/run/e": "\n" }),
      "team",
    );
    expect(empty.ok).toBe(false);
    const d = withOidc({ clientSecretFile: "/run/x" });
    const throwing = {
      ...d,
      readFile: (p: string) => {
        if (p === "/run/x") throw new Error(`EACCES ${SECRET}`);
        return d.readFile(p);
      },
    };
    const r = oidcFor(throwing, "team");
    expect(r).toEqual({
      ok: false,
      error: "team: oidc.clientSecretFile /run/x is missing or empty",
    });
  });

  it("should refuse both keys, a bad variable name and an empty path", () => {
    const both = oidcFor(
      withOidc(
        { clientSecretEnv: "A", clientSecretFile: "/run/s" },
        { A: SECRET },
        { "/run/s": SECRET },
      ),
      "team",
    );
    expect(both.ok).toBe(false);
    expect(both.ok ? "" : both.error).toContain("clientSecret");
    expect(both.ok ? "" : both.error).not.toContain(SECRET);
    for (const bad of ["1A", "A-B", "", "A B"]) {
      expect(oidcFor(withOidc({ clientSecretEnv: bad }), "team").ok).toBe(
        false,
      );
    }
    expect(oidcFor(withOidc({ clientSecretFile: "" }), "team").ok).toBe(false);
  });

  it("should have no clientSecret when neither key is set", () => {
    const r = oidcFor(withOidc({}), "team");
    expect(r.ok && "clientSecret" in r.oidc).toBe(false);
  });
});

describe("oidc.bearer", () => {
  it("should default to access_token and accept id_token", () => {
    const a = oidcFor(withOidc({}), "team");
    expect(a.ok && a.oidc.bearer).toBe("access_token");
    const b = oidcFor(withOidc({ bearer: "id_token" }), "team");
    expect(b.ok && b.oidc.bearer).toBe("id_token");
  });

  it("should refuse another value", () => {
    const r = oidcFor(withOidc({ bearer: "refresh_token" }), "team");
    expect(r.ok).toBe(false);
    expect(r.ok ? "" : r.error).toContain("bearer");
  });
});
