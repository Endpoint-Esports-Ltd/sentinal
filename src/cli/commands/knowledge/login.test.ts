import { describe, it, expect, afterEach } from "bun:test";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeIdp, OIDC } from "../../../knowledge/client/login-fixture.js";
import { loginStorePath } from "../../../knowledge/client/token.js";
import { runLogin, runLogout } from "./login.js";

let home = "";
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

function setup(servers: unknown[], script = ["ok"] as const) {
  home = makeTmpDir();
  writeFileSync(join(home, "knowledge.json"), JSON.stringify({ servers }));
  const idp = fakeIdp([...script]);
  const printed: string[] = [];
  const deps = {
    env: { SENTINAL_HOME: home },
    readFile: (p: string) => {
      try {
        return readFileSync(p, "utf-8");
      } catch {
        return null;
      }
    },
    homedir: () => home,
    fetch: idp.fetch,
    now: idp.now,
    sleep: idp.sleep,
    print: (l: string) => printed.push(l),
  };
  return { idp, deps, printed };
}

const login = (name: string, extra: Record<string, unknown> = {}) => ({
  name,
  url: "https://k.example",
  login: true,
  oidc: { issuer: OIDC.issuer, clientId: OIDC.clientId },
  ...extra,
});

describe("knowledge login", () => {
  it("should log in to the only login server and print no secret", async () => {
    const { deps, printed } = setup([
      login("team"),
      { name: "ro", url: "https://k.example", token: "t" },
    ]);
    const r = await runLogin({}, deps);
    expect(r.exitCode).toBe(0);
    expect(existsSync(loginStorePath(home, "team"))).toBe(true);
    const all = [...printed, ...r.lines].join("\n");
    expect(all).toContain("ABCD-EFGH");
    expect(all).toContain("Logged in to team");
    expect(all).not.toMatch(/at-1|rt-1|dc-secret/);
  });

  it("should require --route when several login servers exist", async () => {
    const { deps } = setup([login("a"), login("b")]);
    const r = await runLogin({}, deps);
    expect(r.exitCode).toBe(1);
    expect(r.lines.join("\n")).toContain("a, b");
    expect((await runLogin({ route: "b" }, deps)).exitCode).toBe(0);
  });

  it("should refuse an --issuer other than the configured one", async () => {
    const { deps } = setup([login("team")]);
    const r = await runLogin({ issuer: "https://evil.example" }, deps);
    expect(r.exitCode).toBe(1);
    expect(r.lines.join("\n")).toContain("configured issuer");
    expect((await runLogin({ issuer: `${OIDC.issuer}/` }, deps)).exitCode).toBe(
      0,
    );
  });

  it("should exit 1 on a denied login", async () => {
    const { deps } = setup([login("team")], ["access_denied"] as never);
    const r = await runLogin({}, deps);
    expect(r.exitCode).toBe(1);
    expect(r.lines.join("\n")).toContain("denied");
  });

  it("should report a server without oidc settings", async () => {
    const { deps } = setup([
      { name: "team", url: "https://k.example", login: true },
    ]);
    const r = await runLogin({}, deps);
    expect(r.exitCode).toBe(1);
    expect(r.lines.join("\n")).toContain("oidc");
  });
});

describe("knowledge logout", () => {
  it("should remove the store and revoke best-effort", async () => {
    const { deps, idp } = setup([login("team")]);
    await runLogin({}, deps);
    const r = await runLogout({}, deps);
    expect(r.exitCode).toBe(0);
    expect(r.lines.join("\n")).toContain("Logged out of team");
    expect(existsSync(loginStorePath(home, "team"))).toBe(false);
    expect(idp.revoked).toEqual(["rt-1"]);
    const again = await runLogout({}, deps);
    expect(again.lines.join("\n")).toContain("not logged in");
  });
});
