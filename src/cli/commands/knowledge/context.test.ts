import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { writeLoginStore } from "../../../knowledge/client/login.js";
import { fakeIdp, OIDC } from "../../../knowledge/client/login-fixture.js";
import { PID_A } from "../../../knowledge/server/testing/app-fixture.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

describe("openKnowledge", () => {
  it("should open the store and a routed client for the cwd's project", async () => {
    tmp = realpathSync(makeTmpDir());
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const server = await fakeServer();
    const ctx = await openKnowledge(cliTestDeps(tmp, repo, server));
    try {
      expect(ctx.projectKey).toBe(repo);
      expect(ctx.client.enabled).toBe(true);
      expect(ctx.op).not.toBeNull();
      const r = await ctx.client.routeFor(repo);
      expect(r?.projectId).toBe(PID_A);
    } finally {
      await ctx.close();
    }
  });

  it("should give a disabled client without a configured server", async () => {
    tmp = realpathSync(makeTmpDir());
    const server = await fakeServer();
    const deps = cliTestDeps(tmp, tmp, server);
    const ctx = await openKnowledge({
      ...deps,
      env: { SENTINAL_HOME: tmp },
    });
    try {
      expect(ctx.client.enabled).toBe(false);
      expect(ctx.op).toBeNull();
    } finally {
      await ctx.close();
    }
  });

  it("should refresh a login at a host allowed by oidc.endpointHosts", async () => {
    tmp = realpathSync(makeTmpDir());
    const idp = fakeIdp([], {}, { endpointBase: "https://tokens.example" });
    writeFileSync(
      join(tmp, "knowledge.json"),
      JSON.stringify({
        servers: [
          {
            name: "team",
            url: "https://k.example",
            login: true,
            oidc: {
              issuer: OIDC.issuer,
              clientId: OIDC.clientId,
              endpointHosts: ["tokens.example"],
            },
          },
        ],
      }),
    );
    writeLoginStore(tmp, "team", {
      accessToken: "at-0",
      expiresAt: idp.now() + 1000,
      refreshToken: "rt-0",
      tokenEndpoint: "https://tokens.example/oauth/token",
      clientId: OIDC.clientId,
      issuer: OIDC.issuer,
      loginId: "login-a",
    });
    const deps = cliTestDeps(tmp, tmp, await fakeServer());
    const ctx = await openKnowledge({
      ...deps,
      env: { SENTINAL_HOME: tmp },
      fetch: idp.fetch as never,
      now: idp.now,
    });
    try {
      expect(idp.refreshes).toEqual(["rt-0"]);
      expect(ctx.warnings.filter((w) => w.startsWith("team:"))).toEqual([]);
    } finally {
      await ctx.close();
    }
  });
});
