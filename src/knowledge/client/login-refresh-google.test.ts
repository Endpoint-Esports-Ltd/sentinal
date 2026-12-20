/**
 * Refresh for client-secret and id_token logins: the secret from the CURRENT
 * oidc config, the id_token as the new bearer with the same identity, and
 * refusals (unresolvable secret, changed bearer) before any request.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { makeTmpDir } from "../../test-helpers.js";
import { readLoginStore, writeLoginStore, type LoginStore } from "./login.js";
import { oidcFor, Secret, type OidcConfig } from "./login-config.js";
import { fakeIdp, OIDC } from "./login-fixture.js";
import { refreshLogins } from "./login-refresh.js";

const SECRET = "gcs-very-secret-value";
const IDENTITY = `${OIDC.issuer}|user-1|org-9`;
let home = "";
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

function seed(now: number, extra: Partial<LoginStore> = {}) {
  home = home || makeTmpDir();
  writeLoginStore(home, "team", {
    accessToken: "bearer-0",
    expiresAt: now + 60_000,
    refreshToken: "rt-0",
    tokenEndpoint: `${OIDC.issuer}/oauth/token`,
    clientId: OIDC.clientId,
    issuer: OIDC.issuer,
    identity: IDENTITY,
    loginId: "login-a",
    ...extra,
  });
}

function refresh(idp: ReturnType<typeof fakeIdp>, oidc: OidcConfig) {
  const warnings: string[] = [];
  return refreshLogins({
    names: ["team"],
    home,
    fetch: idp.fetch,
    now: idp.now,
    warn: (w) => warnings.push(w),
    oidc: () => ({ ok: true, oidc }) as const,
  }).then((r) => ({ r, warnings }));
}

describe("refresh with a client secret", () => {
  it("should send the configured secret and never warn with it", async () => {
    const idp = fakeIdp([], {}, { requireSecret: SECRET });
    seed(idp.now());
    const { r } = await refresh(idp, {
      ...OIDC,
      clientSecret: new Secret(SECRET),
    });
    expect(r[0]!.status).toBe("refreshed");
    expect(idp.secrets.token).toEqual([SECRET]);
  });

  it("should keep the secret out of the warning when the provider refuses it", async () => {
    const idp = fakeIdp([], {}, { requireSecret: "other" });
    seed(idp.now());
    const { r, warnings } = await refresh(idp, {
      ...OIDC,
      clientSecret: new Secret(SECRET),
    });
    expect(r[0]!.status).toBe("failed");
    expect(warnings.join("\n")).toContain("invalid_client");
    expect(warnings.join("\n")).not.toContain(SECRET);
  });

  it("should refuse without a request when the secret variable is missing (sidecar env)", async () => {
    const idp = fakeIdp([]);
    seed(idp.now());
    const warnings: string[] = [];
    const r = await refreshLogins({
      names: ["team"],
      home,
      fetch: idp.fetch,
      now: idp.now,
      warn: (w) => warnings.push(w),
      oidc: (name) =>
        oidcFor(
          {
            // The sidecar's environment: the shell's variable is not there.
            env: { SENTINAL_KNOWLEDGE_CONFIG: "/cfg/knowledge.json" },
            homedir: () => "/home",
            readFile: (p) =>
              p === "/cfg/knowledge.json"
                ? JSON.stringify({
                    servers: [
                      {
                        name: "team",
                        url: "https://k.example",
                        login: true,
                        oidc: {
                          issuer: OIDC.issuer,
                          clientId: OIDC.clientId,
                          clientSecretEnv: "GOOGLE_SECRET",
                        },
                      },
                    ],
                  })
                : null,
          },
          name,
        ),
    });
    expect(r[0]!.status).toBe("failed");
    expect(idp.secrets.token).toEqual([]);
    expect(warnings.join("\n")).toContain("GOOGLE_SECRET");
  });
});

describe("refresh with bearer id_token", () => {
  const idOidc: OidcConfig = { ...OIDC, bearer: "id_token" };

  it("should replace the bearer with the new id_token and its exp", async () => {
    const idp = fakeIdp([]);
    seed(idp.now(), { bearer: "id_token" });
    const { r, warnings } = await refresh(idp, idOidc);
    expect(r[0]!.status).toBe("refreshed");
    expect(warnings).toEqual([]);
    const store = readLoginStore(home, "team")!;
    expect(store.accessToken).toBe(idp.idTokens[0]!);
    expect(store.bearer).toBe("id_token");
    expect(store.expiresAt).toBe((Math.floor(idp.now() / 1000) + 3600) * 1000);
    expect(store.identity).toBe(IDENTITY);
  });

  it("should warn and keep the store when no id_token comes back", async () => {
    const idp = fakeIdp([], {}, { idToken: false });
    seed(idp.now(), { bearer: "id_token" });
    const before = readLoginStore(home, "team");
    const { r, warnings } = await refresh(idp, idOidc);
    expect(r[0]!.status).toBe("failed");
    expect(warnings.join("\n")).toContain(
      "the provider returned no id_token on refresh",
    );
    expect(readLoginStore(home, "team")).toEqual(before);
  });

  it("should refuse an id_token naming another identity", async () => {
    const idp = fakeIdp(
      [],
      {},
      {
        idClaims: () => ({
          iss: OIDC.issuer,
          sub: "someone-else",
          [OIDC.tenantClaim]: "org-9",
          exp: 9_999_999_999,
        }),
      },
    );
    seed(idp.now(), { bearer: "id_token" });
    const before = readLoginStore(home, "team");
    const { r, warnings } = await refresh(idp, idOidc);
    expect(r[0]!.status).toBe("failed");
    expect(warnings.join("\n")).toContain("different identity");
    expect(readLoginStore(home, "team")).toEqual(before);
  });

  it("should compare issuer and subject only without an oidc lookup", async () => {
    const claims = (sub: string) => () => ({
      iss: OIDC.issuer,
      sub,
      // The tenant claim name is unknown without the config: not compared.
      [OIDC.tenantClaim]: "another-org",
      exp: 9_999_999_999,
    });
    const noLookup = (idp: ReturnType<typeof fakeIdp>) =>
      refreshLogins({ names: ["team"], home, fetch: idp.fetch, now: idp.now });

    const same = fakeIdp([], {}, { idClaims: claims("user-1") });
    seed(same.now(), { bearer: "id_token" });
    expect((await noLookup(same))[0]!.status).toBe("refreshed");
    expect(readLoginStore(home, "team")!.accessToken).toBe(same.idTokens[0]!);

    rmSync(home, { recursive: true, force: true });
    home = "";
    const other = fakeIdp([], {}, { idClaims: claims("someone-else") });
    seed(other.now(), { bearer: "id_token" });
    const before = readLoginStore(home, "team");
    expect((await noLookup(other))[0]!.status).toBe("failed");
    expect(readLoginStore(home, "team")).toEqual(before);
  });

  it("should refuse without a request when the configured bearer changed", async () => {
    const idp = fakeIdp([]);
    seed(idp.now());
    const { r, warnings } = await refresh(idp, idOidc);
    expect(r[0]!.status).toBe("failed");
    expect(warnings.join("\n")).toContain("bearer changed");
    expect(idp.refreshes).toEqual([]);
  });
});
