import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { PID_A } from "../../../knowledge/server/testing/app-fixture.js";
import { cliTestDeps } from "./cli-fixture.js";
import { openKnowledge } from "./context.js";
import { runServers } from "./servers.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

describe("knowledge servers", () => {
  it("should list servers with the credential kind only and the resolution", async () => {
    tmp = realpathSync(makeTmpDir());
    const repo = join(tmp, "repo");
    mkdirSync(repo);
    writeFileSync(
      join(tmp, "knowledge.json"),
      JSON.stringify({
        servers: [
          { name: "other", url: "https://o.example", token: "s3cret-token" },
        ],
      }),
    );
    const ctx = await openKnowledge(cliTestDeps(tmp, repo, await fakeServer()));
    try {
      const r = await runServers(ctx);
      const out = r.lines.join("\n");
      expect(r.exitCode).toBe(0);
      expect(out).toContain(
        "other  https://o.example  credential: token (inline)",
      );
      expect(out).toContain("env  http://127.0.0.1:9  credential: tokenEnv");
      expect(out).not.toContain("s3cret-token");
      expect(out).not.toContain("alice");
      expect(out).toContain(`Project ${repo}:`);
      expect(out).toContain(PID_A);
    } finally {
      await ctx.close();
    }
  });

  it("should say memory is local without a server", async () => {
    tmp = realpathSync(makeTmpDir());
    const ctx = await openKnowledge({
      ...cliTestDeps(tmp, tmp, await fakeServer()),
      env: { SENTINAL_HOME: tmp },
    });
    try {
      const out = (await runServers(ctx)).lines.join("\n");
      expect(out).toContain("No knowledge server configured");
      expect(out).toContain("local (no knowledge server configured)");
    } finally {
      await ctx.close();
    }
  });
});
