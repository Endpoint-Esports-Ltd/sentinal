import { describe, it, expect, afterEach } from "bun:test";
import { rmSync } from "node:fs";
import { makeTmpDir } from "../../test-helpers.js";
import { readLoginStore, writeLoginStore } from "./login.js";
import { fakeIdp, OIDC } from "./login-fixture.js";
import { refreshLogins, REFRESH_WITHIN_MS } from "./login-refresh.js";

let home = "";
afterEach(() => {
  if (home) rmSync(home, { recursive: true, force: true });
  home = "";
});

function seed(now: number, expiresIn: number, extra = {}) {
  home = home || makeTmpDir();
  writeLoginStore(home, "team", {
    accessToken: "at-0",
    expiresAt: now + expiresIn,
    refreshToken: "rt-0",
    tokenEndpoint: `${OIDC.issuer}/oauth/token`,
    clientId: OIDC.clientId,
    issuer: OIDC.issuer,
    identity: `${OIDC.issuer}|user-1|org-9`,
    loginId: "login-a",
    ...extra,
  });
}

describe("refreshLogins", () => {
  it("should refresh a token near expiry and keep identity and loginId", async () => {
    const idp = fakeIdp([]);
    seed(idp.now(), 60_000);
    const warnings: string[] = [];
    const r = await refreshLogins({
      names: ["team"],
      home,
      fetch: idp.fetch,
      now: idp.now,
      warn: (w) => warnings.push(w),
    });
    expect(r).toEqual([{ name: "team", status: "refreshed" }]);
    expect(idp.refreshes).toEqual(["rt-0"]);
    expect(readLoginStore(home, "team")).toMatchObject({
      accessToken: "at-1",
      refreshToken: "rt-1",
      identity: `${OIDC.issuer}|user-1|org-9`,
      loginId: "login-a",
    });
    expect(warnings).toEqual([]);
  });

  it("should leave a token that is not near expiry alone", async () => {
    const idp = fakeIdp([]);
    seed(idp.now(), REFRESH_WITHIN_MS + 60_000);
    const r = await refreshLogins({
      names: ["team", "absent"],
      home,
      fetch: idp.fetch,
      now: idp.now,
    });
    expect(r.map((x) => x.status)).toEqual(["skipped", "skipped"]);
    expect(idp.refreshes).toEqual([]);
  });

  it("should leave one valid store after two concurrent refreshes", async () => {
    const idp = fakeIdp([], {}, { refresh: ["ok", "invalid_grant"] });
    seed(idp.now(), 1000);
    const warnings: string[] = [];
    const run = () =>
      refreshLogins({
        names: ["team"],
        home,
        fetch: idp.fetch,
        now: idp.now,
        warn: (w) => warnings.push(w),
      });
    const [a, b] = await Promise.all([run(), run()]);
    const statuses = [a[0]!.status, b[0]!.status].sort();
    expect(statuses).toEqual(["concurrent", "refreshed"]);
    expect(readLoginStore(home, "team")).toMatchObject({
      accessToken: "at-1",
      loginId: "login-a",
    });
    expect(warnings).toEqual([]);
  });

  it("should warn without a secret and keep the file when the refresh fails", async () => {
    const idp = fakeIdp([], {}, { refresh: ["invalid_grant"] });
    seed(idp.now(), 1000);
    const warnings: string[] = [];
    const r = await refreshLogins({
      names: ["team"],
      home,
      fetch: idp.fetch,
      now: idp.now,
      warn: (w) => warnings.push(w),
    });
    expect(r[0]!.status).toBe("failed");
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("team");
    expect(warnings[0]).not.toContain("rt-0");
    expect(warnings[0]).not.toContain("at-0");
    expect(readLoginStore(home, "team")!.accessToken).toBe("at-0");
  });

  it("should refuse a token endpoint that is not https", async () => {
    const idp = fakeIdp([]);
    seed(idp.now(), 1000, { tokenEndpoint: "http://id.example/oauth/token" });
    const r = await refreshLogins({
      names: ["team"],
      home,
      fetch: idp.fetch,
      now: idp.now,
      warn: () => {},
    });
    expect(r[0]!.status).toBe("failed");
    expect(idp.refreshes).toEqual([]);
  });

  it("should never throw", async () => {
    const idp = fakeIdp([]);
    seed(idp.now(), 1000);
    const r = await refreshLogins({
      names: ["team"],
      home,
      fetch: async () => {
        throw new Error("boom");
      },
      now: idp.now,
      warn: () => {},
    });
    expect(r[0]!.status).toBe("failed");
  });
});

describe("refresh through the knowledge client", () => {
  it("should refresh a near-expiry login on start and log failures once", async () => {
    const { MemoryStore } = await import("../../memory/store.js");
    const { MemoryService } = await import("../../memory/service.js");
    const { createKnowledgeClient } = await import("./index.js");
    const idp = fakeIdp([], {}, { refresh: ["ok"] });
    seed(idp.now(), 1000);
    const store = new MemoryStore(":memory:");
    const logs: string[] = [];
    const config = JSON.stringify({
      servers: [{ name: "team", url: "https://k.example", login: true }],
    });
    const client = createKnowledgeClient({
      store,
      service: new MemoryService(store),
      env: { SENTINAL_HOME: home },
      fetch: idp.fetch as never,
      now: idp.now,
      sleep: async () => {},
      readFile: (p) =>
        p.endsWith("knowledge.json")
          ? config
          : (() => {
              try {
                return require("node:fs").readFileSync(p, "utf-8");
              } catch {
                return null;
              }
            })(),
      homedir: () => home,
      log: (m) => logs.push(m),
    });
    try {
      client.start({ intervalMs: 60_000 });
      await client.idle();
      expect(idp.refreshes).toEqual(["rt-0"]);
      expect(readLoginStore(home, "team")!.accessToken).toBe("at-1");
      expect(logs).toEqual([]);
    } finally {
      client.stop();
      await client.idle();
      store.close();
    }
  });
});
