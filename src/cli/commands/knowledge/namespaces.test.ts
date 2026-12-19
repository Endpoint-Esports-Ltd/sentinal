import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { PID_A, PID_B } from "../../../knowledge/server/testing/app-fixture.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";
import { runNamespaces } from "./namespaces.js";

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
  await server.addNamespace("t1", "team-b");
  const ctx = await openKnowledge(cliTestDeps(tmp, repo, server, token));
  return { server, ctx };
}

describe("knowledge namespaces", () => {
  it("should list the writable namespaces for the current project by default", async () => {
    const { server, ctx } = await setup();
    try {
      server.calls.length = 0;
      const r = await runNamespaces(ctx, {});
      expect(r.exitCode).toBe(0);
      expect(r.lines).toEqual(["env: default, team-b"]);
      expect(server.calls).toContain("GET /v1/namespaces");
    } finally {
      await ctx.close();
    }
  });

  it("should narrow by access and print none", async () => {
    const { ctx } = await setup();
    try {
      const r = await runNamespaces(ctx, { access: "admin" });
      expect(r.exitCode).toBe(0);
      expect(r.lines).toEqual(["env: none"]);
    } finally {
      await ctx.close();
    }
  });

  it("should apply --project to a project-restricted token", async () => {
    const { ctx } = await setup("narrow");
    try {
      expect((await runNamespaces(ctx, { project: PID_A })).lines).toEqual([
        "env: default, team-b",
      ]);
      expect((await runNamespaces(ctx, { project: PID_B })).lines).toEqual([
        "env: none",
      ]);
    } finally {
      await ctx.close();
    }
  });

  it("should print JSON with --json", async () => {
    const { ctx } = await setup();
    try {
      const r = await runNamespaces(ctx, { access: "read", json: true });
      expect(r.exitCode).toBe(0);
      expect(JSON.parse(r.lines.join("\n"))).toEqual({
        access: "read",
        project: PID_A,
        servers: [{ server: "env", namespaces: ["default", "team-b"] }],
      });
    } finally {
      await ctx.close();
    }
  });

  it("should exit 1 when a server is unreachable or refuses the token", async () => {
    const down = await setup();
    try {
      down.server.setDown(true);
      const r = await runNamespaces(down.ctx, {});
      expect(r.exitCode).toBe(1);
      expect(r.lines[0]).toStartWith("env: error: ");
    } finally {
      await down.ctx.close();
    }
    clearHttpRegistry();
    rmSync(tmp, { recursive: true, force: true });
    const refused = await setup("nobody");
    try {
      const r = await runNamespaces(refused.ctx, {});
      expect(r.exitCode).toBe(1);
      expect(r.lines[0]).toContain("not authenticated");
    } finally {
      await refused.ctx.close();
    }
  });

  it("should reject a bad option with exit 2", async () => {
    const { ctx } = await setup();
    try {
      expect((await runNamespaces(ctx, { access: "own" })).exitCode).toBe(2);
      expect((await runNamespaces(ctx, { project: "nope" })).exitCode).toBe(2);
      expect((await runNamespaces(ctx, { server: "other" })).exitCode).toBe(2);
    } finally {
      await ctx.close();
    }
  });
});
