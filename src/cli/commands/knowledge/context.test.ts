import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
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
});
