import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";
import { parseDuration, runFlush } from "./flush.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

const input = (projectPath: string) => ({
  sessionId: "s",
  projectPath,
  timestamp: Date.now(),
  type: "decision" as const,
  title: "queued",
  content: "c",
  filePaths: [],
  tags: [],
  metadata: {},
});

describe("knowledge flush", () => {
  it("should exit 1 with the count while the server is down, 0 after", async () => {
    tmp = realpathSync(makeTmpDir());
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    const server = await fakeServer();
    const ctx = await openKnowledge(cliTestDeps(tmp, repo, server));
    try {
      const r = (await ctx.client.routeFor(repo))!;
      server.setDown(true);
      await ctx.client.addObservation(r, input(repo));
      const down = await runFlush(ctx, { timeout: "200ms" });
      expect(down.exitCode).toBe(1);
      expect(down.lines[0]).toMatch(/unsent [1-9]/);
      server.setDown(false);
      const up = await runFlush(ctx, { timeout: "5s" });
      expect(up.lines[0]).toBe("sent 1, unsent 0 (dead letters 0)");
      expect(up.exitCode).toBe(0);
    } finally {
      await ctx.close();
    }
  });
});

describe("parseDuration", () => {
  it("should read ms, s and m", () => {
    expect(parseDuration("30s", 1)).toBe(30_000);
    expect(parseDuration("2m", 1)).toBe(120_000);
    expect(parseDuration("150ms", 1)).toBe(150);
    expect(parseDuration("75", 1)).toBe(75);
    expect(parseDuration("x", 9)).toBe(9);
    expect(parseDuration(undefined, 9)).toBe(9);
  });
});
