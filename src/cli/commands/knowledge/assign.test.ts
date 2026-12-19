import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { PID_A, obs } from "../../../knowledge/server/testing/app-fixture.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";
import { runAssign } from "./assign.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

async function setup(
  prepare?: (s: Awaited<ReturnType<typeof fakeServer>>) => Promise<void>,
) {
  tmp = realpathSync(makeTmpDir());
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const server = await fakeServer();
  await prepare?.(server);
  const ctx = await openKnowledge(cliTestDeps(tmp, repo, server));
  return { server, ctx, repo };
}

/** Two namespaces make auto-assignment ambiguous (fake server rule). */
const twoNamespaces = async (s: Awaited<ReturnType<typeof fakeServer>>) => {
  const r = await s.call("PUT", "/v1/admin/namespaces/team-b", { as: "admin" });
  if (r.status !== 201) throw new Error(`namespace: ${r.status}`);
};

describe("knowledge assign", () => {
  it("should assign with flags", async () => {
    const { ctx, server } = await setup(twoNamespaces);
    try {
      const r = await runAssign(
        ctx,
        { namespace: "default" },
        async () => null,
      );
      expect(r.exitCode).toBe(0);
      expect(r.lines.join("\n")).toContain("assigned to env/default");
      const loc = await server.call("POST", "/v1/locate", {
        as: "alice",
        body: { projectIds: [PID_A] },
      });
      expect(JSON.stringify(await loc.json())).toContain('"default"');
    } finally {
      await ctx.close();
    }
  });

  it("should associate a project the server already knows (one hit)", async () => {
    const { ctx } = await setup(async (s) => {
      await s.call("POST", `/v1/projects/${PID_A}/observations`, {
        as: "alice",
        body: obs(),
      });
    });
    try {
      const asked: string[] = [];
      const r = await runAssign(ctx, {}, async (q) => {
        asked.push(q);
        return null;
      });
      expect(asked).toEqual([]);
      expect(r.exitCode).toBe(0);
      expect(r.lines.join("\n")).toMatch(/env\/default/);
    } finally {
      await ctx.close();
    }
  });

  it("should prompt for a namespace when nothing decides it", async () => {
    const { ctx } = await setup(twoNamespaces);
    try {
      const asked: Array<{ q: string; choices: string[] }> = [];
      const r = await runAssign(ctx, {}, async (q, choices) => {
        asked.push({ q, choices });
        return "team-b";
      });
      expect(asked).toHaveLength(1);
      expect(asked[0]!.q).toContain("Namespace");
      expect(asked[0]!.choices).toEqual(["default", "team-b"]);
      expect(r.lines.join("\n")).toContain("assigned to env/team-b");
      expect(r.exitCode).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it("should stop when the prompt is cancelled", async () => {
    const { ctx } = await setup(twoNamespaces);
    try {
      const r = await runAssign(ctx, {}, async () => null);
      expect(r.exitCode).toBe(1);
      expect(r.lines.join("\n")).toContain("cancelled");
    } finally {
      await ctx.close();
    }
  });
});
