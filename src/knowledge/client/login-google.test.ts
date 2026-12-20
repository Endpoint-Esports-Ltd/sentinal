/**
 * Device login against a Google-shaped provider: a client secret on the token
 * and revocation endpoints (never on the device endpoint), `verification_url`
 * instead of `verification_uri`, and the id_token as the bearer.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { readFileSync, rmSync } from "node:fs";
import { makeTmpDir } from "../../test-helpers.js";
import { bearerFor } from "./token.js";
import { deviceLogin, LoginError, logout, readLoginStore } from "./login.js";
import { Secret, type OidcConfig } from "./login-config.js";
import { fakeIdp, OIDC } from "./login-fixture.js";

const SECRET = "gcs-very-secret-value";
let home = "";
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

function run(
  idp: ReturnType<typeof fakeIdp>,
  oidc: OidcConfig,
  printed: string[] = [],
) {
  home = home || makeTmpDir();
  return deviceLogin({
    server: { name: "team" },
    oidc,
    home,
    fetch: idp.fetch,
    now: idp.now,
    sleep: idp.sleep,
    print: (l) => printed.push(l),
  });
}

const withSecret: OidcConfig = { ...OIDC, clientSecret: new Secret(SECRET) };

describe("deviceLogin with a client secret", () => {
  it("should send the secret when polling, never to the device endpoint", async () => {
    const idp = fakeIdp(
      ["authorization_pending", "ok"],
      {},
      {
        requireSecret: SECRET,
      },
    );
    const printed: string[] = [];
    await run(idp, withSecret, printed);
    expect(idp.secrets.device).toEqual([null]);
    expect(idp.secrets.token).toEqual([SECRET, SECRET]);
    expect(readLoginStore(home, "team")!.accessToken).toBe("at-1");
    expect(JSON.stringify(readLoginStore(home, "team"))).not.toContain(SECRET);
    expect(printed.join("\n")).not.toContain(SECRET);
  });

  it("should fail with invalid_client when the provider needs a secret and none is set", async () => {
    const idp = fakeIdp(["ok"], {}, { requireSecret: SECRET });
    const err = await run(idp, OIDC).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(LoginError);
    expect((err as Error).message).toContain("invalid_client");
  });

  it("should never put the secret in an error", async () => {
    const idp = fakeIdp(["ok"], {}, { requireSecret: "another-secret" });
    const err = await run(idp, withSecret).catch((e: unknown) => e);
    expect((err as Error).message).toContain("invalid_client");
    expect((err as Error).message).not.toContain(SECRET);
    const down = await run(
      {
        ...idp,
        fetch: async (u, init) => {
          if (String(u).endsWith("/oauth/token")) {
            throw new Error(`boom ${String(init?.body)}`);
          }
          return idp.fetch(u, init);
        },
      },
      withSecret,
    ).catch((e: unknown) => e);
    expect((down as Error).message).not.toContain(SECRET);
  });

  it("should send the secret on revocation", async () => {
    const idp = fakeIdp(["ok"], {}, { requireSecret: SECRET });
    await run(idp, withSecret);
    const r = await logout({
      home,
      name: "team",
      oidc: withSecret,
      fetch: idp.fetch,
    });
    expect(r.revoked).toBe(true);
    expect(idp.secrets.revoke).toEqual([SECRET]);
  });
});

describe("deviceLogin with verification_url", () => {
  it("should print verification_url when verification_uri is absent", async () => {
    const idp = fakeIdp(["ok"], {}, { verificationUrlKey: "verification_url" });
    const printed: string[] = [];
    await run(idp, OIDC, printed);
    expect(printed[0]).toBe(
      "Open https://id.example/device and enter the code: ABCD-EFGH",
    );
  });
});

describe("deviceLogin with bearer id_token", () => {
  const idOidc: OidcConfig = { ...OIDC, bearer: "id_token" };

  it("should store the id_token with its exp as the bearer", async () => {
    const idp = fakeIdp(["ok"]);
    const r = await run(idp, idOidc);
    const store = readLoginStore(home, "team")!;
    expect(store.bearer).toBe("id_token");
    expect(store.accessToken).toBe(idp.idTokens[0]!);
    const exp = Math.floor(idp.now() / 1000) + 3600;
    expect(store.expiresAt).toBe(exp * 1000);
    expect(r.expiresAt).toBe(exp * 1000);
    const b = bearerFor(
      { name: "team", login: true },
      {
        env: {},
        readFile: (p) => readFileSync(p, "utf-8"),
        home,
        now: idp.now,
      },
    );
    expect(b.token).toBe(idp.idTokens[0]!);
  });

  it("should fail when the token response has no id_token", async () => {
    const idp = fakeIdp(["ok"], {}, { idToken: false });
    const err = await run(idp, idOidc).catch((e: unknown) => e);
    expect((err as Error).message).toBe(
      "the token response has no id_token (oidc.bearer is id_token)",
    );
  });

  it("should record no bearer key in access-token mode", async () => {
    await run(fakeIdp(["ok"]), OIDC);
    expect("bearer" in readLoginStore(home, "team")!).toBe(false);
  });
});
