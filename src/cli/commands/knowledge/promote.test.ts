import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";
import { runPromote } from "./promote.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

describe("knowledge promote", () => {
  it("should promote, then share with --shared, and refuse local ids", async () => {
    tmp = realpathSync(makeTmpDir());
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const ctx = await openKnowledge(cliTestDeps(tmp, repo, await fakeServer()));
    try {
      const r = (await ctx.client.routeFor(repo))!;
      const w = await ctx.client.addObservation(
        r,
        {
          sessionId: "s",
          projectPath: repo,
          timestamp: Date.now(),
          type: "decision",
          title: "private",
          content: "c",
          filePaths: [],
          tags: [],
          metadata: {},
        },
        { visibility: "private" },
      );
      expect(await runPromote(ctx, String(w.id), {})).toEqual({
        lines: [`#${w.id}: promoted`],
        exitCode: 0,
      });
      expect(
        (await runPromote(ctx, String(w.id), { shared: true })).lines,
      ).toEqual([`#${w.id}: shared`]);
      const local = await runPromote(ctx, "5", {});
      expect(local.exitCode).toBe(1);
      expect(local.lines[0]).toContain("not on a knowledge server");
      expect((await runPromote(ctx, "abc", {})).exitCode).toBe(2);
    } finally {
      await ctx.close();
    }
  });
});
