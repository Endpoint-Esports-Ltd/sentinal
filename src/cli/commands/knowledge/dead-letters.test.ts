import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";
import { runDeadLetters } from "./dead-letters.js";
import { runFlush } from "./flush.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

const input = (projectPath: string, title: string) => ({
  sessionId: "s",
  projectPath,
  timestamp: Date.now(),
  type: "decision" as const,
  title,
  content: "secret body text",
  filePaths: [],
  tags: [],
  metadata: {},
});

/** Queue a create and a patch as alice, then reopen as bob (rotation). */
async function rotated() {
  tmp = realpathSync(makeTmpDir());
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const server = await fakeServer();
  const a = await openKnowledge(cliTestDeps(tmp, repo, server, "alice"));
  const r = (await a.client.routeFor(repo))!;
  const sent = await a.client.addObservation(r, input(repo, "sent row"));
  server.setDown(true);
  await a.client.addObservation(r, input(repo, "queued row"));
  await a.client.update(sent.id, { title: "patched" });
  await a.close();
  server.setDown(false);
  const b = await openKnowledge(cliTestDeps(tmp, repo, server, "bob"));
  await runFlush(b, { timeout: "2s" });
  return { server, ctx: b };
}

describe("knowledge dead-letters", () => {
  it("should list ids and counts only, never content", async () => {
    const { ctx } = await rotated();
    try {
      const r = await runDeadLetters(ctx, {});
      const out = r.lines.join("\n");
      expect(out).toContain("2 dead letter(s):");
      expect(out).toContain("principal-changed");
      expect(out).not.toContain("secret body text");
      expect(out).not.toContain("queued row");
    } finally {
      await ctx.close();
    }
  });

  it("should requeue a create, and a patch only with --yes", async () => {
    const { ctx } = await rotated();
    try {
      const list = ctx.client.deadLetters()!.list();
      const create = list.find((d) => d.kind === "create")!;
      const patch = list.find((d) => d.kind === "patch")!;
      const c = await runDeadLetters(ctx, { requeue: String(create.id) });
      expect(c).toEqual({
        lines: [`#${create.id}: requeued to env`],
        exitCode: 0,
      });
      const p = await runDeadLetters(ctx, { requeue: String(patch.id) });
      expect(p.exitCode).toBe(1);
      expect(p.lines[0]).toContain("--yes");
      expect(p.lines[0]).toContain("remote id");
      const y = await runDeadLetters(ctx, {
        requeue: String(patch.id),
        yes: true,
      });
      expect(y.exitCode).toBe(0);
      expect(ctx.client.deadLetters()!.count()).toBe(0);
    } finally {
      await ctx.close();
    }
  });

  it("should drop one or all", async () => {
    const { ctx } = await rotated();
    try {
      const [first] = ctx.client.deadLetters()!.list();
      expect(await runDeadLetters(ctx, { drop: String(first!.id) })).toEqual({
        lines: ["dropped 1 dead letter(s)"],
        exitCode: 0,
      });
      expect((await runDeadLetters(ctx, { drop: "all" })).lines).toEqual([
        "dropped 1 dead letter(s)",
      ]);
      expect((await runDeadLetters(ctx, {})).lines).toEqual([
        "No dead letters.",
      ]);
      expect((await runDeadLetters(ctx, { drop: "x" })).exitCode).toBe(2);
    } finally {
      await ctx.close();
    }
  });
});
