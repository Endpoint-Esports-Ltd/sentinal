/**
 * End-to-end: createAuthenticator against a loopback fake IdP (real fetch,
 * real discovery, JWKS and introspection) — never a real IdP.
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  spyOn,
} from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createAuthenticator,
  type AuthenticatorConfig,
} from "./authenticate.js";
import { authorize } from "./authorize.js";
import { ZITADEL_ROLES_CLAIM, ZITADEL_TENANT_CLAIM } from "./claims.js";
import {
  generateSigningKey,
  signJwt,
  startFakeIdp,
  type FakeIdp,
  type SigningKey,
} from "./fake-idp.js";
import { isAuthFailure, type AuthResult, type Principal } from "./principal.js";
import { hashToken } from "./tokens-file.js";

const AUD = "knowledge-api";
const ORG = "org-42";
const PAT = "zitadel-pat-opaque-value";
const STATIC = "skt_integration-static-token";
const PID = `pid1_${"e".repeat(64)}`;

let idp: FakeIdp;
let keys: Record<string, SigningKey>;
let dir: string;
let tokensFile: string;
const logs: string[] = [];

beforeAll(async () => {
  keys = {
    RS256: await generateSigningKey("RS256", "rsa-1"),
    ES256: await generateSigningKey("ES256", "ec-1"),
    EdDSA: await generateSigningKey("EdDSA", "ed-1"),
  };
  idp = startFakeIdp({
    keys: Object.values(keys),
    client: { id: "knowledge-server", secret: "client-secret-value" },
    introspect: (token) =>
      token === PAT
        ? {
            active: true,
            iss: idp.issuer,
            aud: [AUD, "other"],
            sub: "pat-user",
            exp: Math.floor(Date.now() / 1000) + 600,
            [ZITADEL_TENANT_CLAIM]: ORG,
            [ZITADEL_ROLES_CLAIM]: {
              "knowledge:endpoint:write": { [ORG]: "acme.test" },
            },
          }
        : { active: false },
  });
  dir = mkdtempSync(join(tmpdir(), "sentinal-auth-int-"));
  tokensFile = join(dir, "tokens.json");
  writeFileSync(
    tokensFile,
    JSON.stringify({
      version: 1,
      tokens: [
        {
          id: "s",
          sha256: hashToken(STATIC),
          tenant: "default",
          subject: "ci",
          scopes: ["knowledge:write"],
          namespaces: ["endpoint"],
        },
      ],
    }),
  );
});

afterAll(() => {
  idp.stop();
  rmSync(dir, { recursive: true, force: true });
});
afterEach(() => {
  logs.length = 0;
});

function make(over: Partial<AuthenticatorConfig> = {}) {
  return createAuthenticator({
    modes: ["tokens", "oidc"],
    tokensFile,
    oidc: {
      issuer: idp.issuer,
      audience: AUD,
      clientId: "knowledge-server",
      clientSecret: "client-secret-value",
      jwksCooldownMs: 0,
    },
    log: (level, message, fields) =>
      logs.push(JSON.stringify({ level, message, fields })),
    ...over,
  });
}

const bearer = (t: string) =>
  new Request("http://127.0.0.1/v1/projects/x", {
    headers: { authorization: `Bearer ${t}` },
  });

function principal(r: AuthResult): Principal {
  if (isAuthFailure(r))
    throw new Error(`expected a principal, got: ${r.description}`);
  return r;
}

const accessClaims = (extra: Record<string, unknown> = {}) => ({
  iss: idp.issuer,
  aud: AUD,
  sub: "user-7",
  exp: Math.floor(Date.now() / 1000) + 300,
  scope: "openid knowledge:read",
  [ZITADEL_TENANT_CLAIM]: ORG,
  [ZITADEL_ROLES_CLAIM]: { "knowledge:hcd:write": { [ORG]: "acme.test" } },
  ...extra,
});

describe("integration — OIDC JWT", () => {
  for (const alg of ["RS256", "ES256", "EdDSA"] as const) {
    it(`should authenticate a ${alg} access token end to end`, async () => {
      const p = principal(
        await make().authenticate(
          bearer(await signJwt(keys[alg]!, accessClaims())),
        ),
      );
      expect(p).toMatchObject({ tenantId: ORG, subject: "user-7", via: "jwt" });
      expect(authorize(p, "write", "hcd", PID).ok).toBe(true);
      expect(authorize(p, "write", "endpoint", PID).ok).toBe(false);
    });
  }

  it("should accept a rotated signing key", async () => {
    const auth = make();
    principal(
      await auth.authenticate(
        bearer(await signJwt(keys.ES256!, accessClaims())),
      ),
    );
    const rotated = await generateSigningKey("ES256", "ec-2");
    idp.setKeys([...Object.values(keys), rotated]);
    try {
      principal(
        await auth.authenticate(bearer(await signJwt(rotated, accessClaims()))),
      );
    } finally {
      idp.setKeys(Object.values(keys));
    }
  });

  it("should reject an expired JWT and never send it to introspection", async () => {
    const before = idp.requests.filter((r) => r === "/introspect").length;
    const token = await signJwt(
      keys.RS256!,
      accessClaims({ exp: Math.floor(Date.now() / 1000) - 600 }),
    );
    const r = await make().authenticate(bearer(token));
    expect(r).toMatchObject({ ok: false, status: 401, error: "invalid_token" });
    expect(idp.requests.filter((r) => r === "/introspect").length).toBe(before);
  });

  it("should reject a JWT signed by an unknown key", async () => {
    const stranger = await generateSigningKey("EdDSA", "ed-1");
    expect(
      isAuthFailure(
        await make().authenticate(
          bearer(await signJwt(stranger, accessClaims())),
        ),
      ),
    ).toBe(true);
  });

  it("should treat any three-segment token as a JWT and never introspect it", async () => {
    const before = idp.requests.filter((r) => r === "/introspect").length;
    const r = await make().authenticate(bearer("abc.def.ghi"));
    expect(r).toMatchObject({ ok: false, status: 401 });
    expect(idp.requests.filter((r) => r === "/introspect").length).toBe(before);
  });

  it("should accept an issuer alias only when OIDC_ISSUER_ALIASES lists it", async () => {
    const alias = "idp.alias.test";
    const token = await signJwt(keys.ES256!, accessClaims({ iss: alias }));
    expect(await make().authenticate(bearer(token))).toMatchObject({
      ok: false,
      description: "issuer mismatch",
    });
    const aliased = make({
      oidc: {
        issuer: idp.issuer,
        audience: AUD,
        jwksCooldownMs: 0,
        issuerAliases: [alias],
      },
    });
    expect(principal(await aliased.authenticate(bearer(token)))).toMatchObject({
      tenantId: ORG,
      subject: "user-7",
      via: "jwt",
    });
  });

  it("should reject a token for another audience", async () => {
    const token = await signJwt(
      keys.ES256!,
      accessClaims({ aud: "someone-else" }),
    );
    expect(isAuthFailure(await make().authenticate(bearer(token)))).toBe(true);
  });
});

describe("integration — introspection, static tokens, outages", () => {
  it("should authenticate a Zitadel-shaped opaque PAT through introspection", async () => {
    const p = principal(await make().authenticate(bearer(PAT)));
    expect(p).toMatchObject({
      tenantId: ORG,
      subject: "pat-user",
      via: "introspection",
    });
    expect(authorize(p, "write", "endpoint", PID).ok).toBe(true);
  });

  it("should reject an inactive opaque token", async () => {
    expect(await make().authenticate(bearer("not-a-real-pat"))).toMatchObject({
      ok: false,
      status: 401,
    });
  });

  it("should authenticate a static token without contacting the IdP", async () => {
    const before = idp.requests.length;
    const p = principal(await make().authenticate(bearer(STATIC)));
    expect(p.subject).toBe("token:ci");
    expect(idp.requests.length).toBe(before);
  });

  it("should never send an unknown skt_ token to introspection", async () => {
    const before = idp.requests.filter((r) => r === "/introspect").length;
    expect(
      isAuthFailure(await make().authenticate(bearer("skt_unknown"))),
    ).toBe(true);
    expect(idp.requests.filter((r) => r === "/introspect").length).toBe(before);
  });

  it("should answer 503 when the IdP is unreachable", async () => {
    const auth = createAuthenticator({
      modes: ["oidc"],
      oidc: {
        issuer: "http://127.0.0.1:1",
        audience: AUD,
        clientId: "c",
        clientSecret: "s",
      },
    });
    expect(await auth.authenticate(bearer(PAT))).toMatchObject({
      ok: false,
      status: 503,
    });
    const jwt = await signJwt(keys.ES256!, accessClaims());
    expect(await auth.authenticate(bearer(jwt))).toMatchObject({
      ok: false,
      status: 503,
    });
  });

  it("never logs tokens or the client secret", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (m) => spyOn(console, m).mockImplementation(() => {}),
    );
    try {
      const auth = make();
      const jwt = await signJwt(keys.RS256!, accessClaims());
      const badJwt = await signJwt(keys.RS256!, accessClaims({ aud: "x" }));
      for (const t of [
        jwt,
        badJwt,
        PAT,
        "inactive-opaque",
        STATIC,
        "skt_nope",
      ]) {
        await auth.authenticate(bearer(t));
      }
      const consoleText = spies
        .flatMap((s) => s.mock.calls.map((c) => JSON.stringify(c)))
        .join("\n");
      const all = logs.join("\n") + consoleText;
      expect(logs.length).toBeGreaterThan(0);
      for (const secret of [
        jwt,
        badJwt,
        PAT,
        "inactive-opaque",
        STATIC,
        "skt_nope",
        "client-secret-value",
      ]) {
        expect(all).not.toContain(secret);
      }
    } finally {
      for (const s of spies) s.mockRestore();
    }
  });
});
