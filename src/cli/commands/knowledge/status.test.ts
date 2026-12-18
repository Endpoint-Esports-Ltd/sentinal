import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";
import { runStatus } from "./status.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

async function setup(token = "alice") {
  tmp = realpathSync(makeTmpDir());
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const server = await fakeServer();
  return {
    server,
    ctx: await openKnowledge(cliTestDeps(tmp, repo, server, token)),
  };
}

describe("knowledge status", () => {
  it("should report reachability, auth and the outbox per route", async () => {
    const { ctx } = await setup();
    try {
      const r = await runStatus(ctx);
      const out = r.lines.join("\n");
      expect(out).toContain("reachable: yes (protocol 1");
      expect(out).toContain("auth: ok");
      expect(out).toContain("outbox: 0 queued, 0 dead letter(s)");
      expect(r.exitCode).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it("should exit 1 and say unreachable when the server is down", async () => {
    const { ctx, server } = await setup();
    server.setDown(true);
    try {
      const r = await runStatus(ctx);
      expect(r.lines.join("\n")).toContain("reachable: no");
      expect(r.exitCode).toBe(1);
    } finally {
      await ctx.close();
    }
  });

  it("should say unauthorized for an unknown token", async () => {
    const { ctx } = await setup("nobody-at-all");
    try {
      const r = await runStatus(ctx);
      expect(r.lines.join("\n")).toContain("auth: unauthorized");
    } finally {
      await ctx.close();
    }
  });
});
