import { describe, it, expect, afterEach } from "bun:test";
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { bearerFor, loginStorePath, scopeSubject } from "./token.js";
import {
  deviceLogin,
  discover,
  identityFromIdToken,
  LoginError,
  logout,
  readLoginStore,
} from "./login.js";
import { fakeIdp, idToken, OIDC } from "./login-fixture.js";

let home = "";
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

const SERVER = { name: "team" };

function run(idp: ReturnType<typeof fakeIdp>, printed: string[] = []) {
  home = home || makeTmpDir();
  return deviceLogin({
    server: SERVER,
    oidc: OIDC,
    home,
    fetch: idp.fetch,
    now: idp.now,
    sleep: idp.sleep,
    print: (l) => printed.push(l),
  });
}

describe("deviceLogin", () => {
  it("should poll through pending and slow_down and write a 0600 store", async () => {
    const idp = fakeIdp(["authorization_pending", "slow_down", "ok"]);
    const printed: string[] = [];
    const r = await run(idp, printed);
    const path = loginStorePath(home, "team");
    expect(r.path).toBe(path);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "knowledge-tokens")).mode & 0o777).toBe(0o700);
    const store = readLoginStore(home, "team")!;
    expect(store).toMatchObject({
      accessToken: "at-1",
      refreshToken: "rt-1",
      clientId: "sentinal-cli",
      issuer: OIDC.issuer,
      tokenEndpoint: `${OIDC.issuer}/oauth/token`,
      identity: `${OIDC.issuer}|user-1|org-9`,
    });
    expect(typeof store.loginId).toBe("string");
    // slow_down adds 5 s to the 5 s default interval.
    expect(idp.slept).toEqual([5000, 5000, 10_000]);
    const deps = {
      env: {},
      readFile: (p: string) => readFileSync(p, "utf-8"),
      home,
      now: idp.now,
    };
    expect(bearerFor({ name: "team", login: true }, deps).token).toBe("at-1");
    expect(scopeSubject({ name: "team", login: true }, deps)).toBe(
      `login:${OIDC.issuer}|user-1|org-9`,
    );
    const out = printed.join("\n");
    expect(out).toContain("https://id.example/device");
    expect(out).toContain("ABCD-EFGH");
    expect(out).not.toContain("at-1");
    expect(out).not.toContain("rt-1");
    expect(out).not.toContain("dc-secret");
  });

  it.each(["expired_token", "access_denied"])(
    "should fail on %s without leaking a secret",
    async (code) => {
      const idp = fakeIdp(["authorization_pending", code]);
      let err: unknown;
      try {
        await run(idp);
      } catch (e) {
        err = e;
      }
      expect(err).toBeInstanceOf(LoginError);
      const msg = (err as Error).message;
      expect(msg).toContain(code === "expired_token" ? "expired" : "denied");
      expect(msg).not.toContain("dc-secret");
      expect(existsSync(loginStorePath(home, "team"))).toBe(false);
    },
  );

  it("should refuse a discovery document for another issuer", async () => {
    const idp = fakeIdp(["ok"], { issuer: "https://evil.example" });
    await expect(run(idp)).rejects.toThrow(/issuer/);
  });

  it("should refuse plain-http endpoints from discovery", async () => {
    const idp = fakeIdp(["ok"], {
      token_endpoint: "http://id.example/oauth/token",
    });
    await expect(run(idp)).rejects.toThrow(/https/);
  });

  it("should refuse discovery endpoints on another host than the issuer", async () => {
    for (const key of [
      "token_endpoint",
      "device_authorization_endpoint",
      "revocation_endpoint",
    ]) {
      const idp = fakeIdp(["ok"], { [key]: "https://elsewhere.example/x" });
      await expect(run(idp)).rejects.toThrow(/oidc\.endpointHosts/);
    }
    expect(readLoginStore(home, "team")).toBeNull();
  });

  it("should log in through endpoints on a host listed in oidc.endpointHosts", async () => {
    const idp = fakeIdp(["ok"], {}, { endpointBase: "https://tokens.example" });
    home = makeTmpDir();
    const oidc = { ...OIDC, endpointHosts: ["tokens.example"] };
    await deviceLogin({
      server: SERVER,
      oidc,
      home,
      fetch: idp.fetch,
      now: idp.now,
      sleep: idp.sleep,
      print: () => {},
    });
    expect(readLoginStore(home, "team")?.tokenEndpoint).toBe(
      "https://tokens.example/oauth/token",
    );
    const r = await logout({ home, name: "team", oidc, fetch: idp.fetch });
    expect(r).toEqual({ removed: true, revoked: true });
    expect(idp.revoked).toEqual(["rt-1"]);
  });

  it("should refuse a listed host on another port, and still refuse http", async () => {
    const other = fakeIdp(
      ["ok"],
      {},
      { endpointBase: "https://tokens.example:8443" },
    );
    await expect(
      deviceLogin({
        server: SERVER,
        oidc: { ...OIDC, endpointHosts: ["tokens.example"] },
        home: (home = home || makeTmpDir()),
        fetch: other.fetch,
        now: other.now,
        sleep: other.sleep,
        print: () => {},
      }),
    ).rejects.toThrow(/oidc\.endpointHosts/);
    const http = fakeIdp(["ok"], {}, { endpointBase: "http://tokens.example" });
    await expect(
      discover(http.fetch, OIDC.issuer, ["tokens.example"]),
    ).rejects.toThrow(/https/);
  });

  it("should give a login error for a malformed issuer, not a TypeError", async () => {
    await expect(
      discover(async () => {
        throw new Error("down");
      }, "not a url"),
    ).rejects.toBeInstanceOf(LoginError);
  });

  it("should keep a new loginId and no identity without an id_token", async () => {
    const idp = fakeIdp(["ok"], {}, { idToken: false });
    await run(idp);
    const a = readLoginStore(home, "team")!;
    expect(a.identity).toBeUndefined();
    await run(fakeIdp(["ok"], {}, { idToken: false }));
    expect(readLoginStore(home, "team")!.loginId).not.toBe(a.loginId);
  });
});

describe("identityFromIdToken", () => {
  it("should be issuer|sub|tenant, tenant empty when absent", () => {
    expect(
      identityFromIdToken(
        idToken({ iss: "https://i", sub: "s", tid: "t" }),
        "tid",
      ),
    ).toBe("https://i|s|t");
    expect(
      identityFromIdToken(idToken({ iss: "https://i", sub: "s" }), "tid"),
    ).toBe("https://i|s|");
    expect(identityFromIdToken("garbage", "tid")).toBeNull();
    expect(
      identityFromIdToken(idToken({ iss: "https://i" }), "tid"),
    ).toBeNull();
  });
});

describe("logout", () => {
  it("should revoke the refresh token best-effort and remove the store", async () => {
    const idp = fakeIdp(["ok"]);
    await run(idp);
    const r = await logout({
      home,
      name: "team",
      oidc: OIDC,
      fetch: idp.fetch,
    });
    expect(r).toEqual({ removed: true, revoked: true });
    expect(existsSync(loginStorePath(home, "team"))).toBe(false);
    expect(idp.revoked).toEqual(["rt-1"]);
    expect(
      await logout({ home, name: "team", oidc: OIDC, fetch: idp.fetch }),
    ).toEqual({ removed: false, revoked: false });
  });

  it("should still remove the store when revocation fails", async () => {
    const idp = fakeIdp(["ok"]);
    await run(idp);
    const r = await logout({
      home,
      name: "team",
      oidc: OIDC,
      fetch: async () => {
        throw new Error("down");
      },
    });
    expect(r).toEqual({ removed: true, revoked: false });
  });
});
