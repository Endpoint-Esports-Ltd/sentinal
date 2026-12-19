import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../../test-helpers.js";
import { MemoryStore } from "../../../memory/store.js";
import { fakeServer } from "../../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../../knowledge/client/http.js";
import { PID_A } from "../../../knowledge/server/testing/app-fixture.js";
import { normalizeRemoteUrl } from "../../../project/portable-id-normalize.js";
import {
  portableIdFromOrigin,
  type PortableProjectId,
} from "../../../project/portable-id.js";
import { cliTestDeps } from "./cli-fixture.js";
import { parseMaps, runPush } from "./push.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

const pid = (id: string, portable = true) =>
  ({
    id,
    source: portable ? "origin" : "path",
    displayName: portable ? "github.com/org/repo" : null,
    portable,
    forkAmbiguous: false,
    idFile: "absent",
    warnings: [],
  }) as PortableProjectId;

async function setup(extraConfig?: object) {
  tmp = realpathSync(makeTmpDir());
  const repo = join(tmp, "repo");
  const gone = join(tmp, "gone");
  mkdirSync(repo);
  if (extraConfig) {
    writeFileSync(join(tmp, "knowledge.json"), JSON.stringify(extraConfig));
  }
  const server = await fakeServer();
  const base = cliTestDeps(tmp, repo, server);
  // Local rows written before any routing.
  const store = new MemoryStore(base.dbPath);
  for (const [projectPath, title] of [
    [repo, "repo row 1"],
    [repo, "repo row 2"],
    [gone, "gone row"],
  ] as const) {
    store.insertObservation({
      sessionId: "s",
      projectPath,
      timestamp: Date.now(),
      type: "decision",
      title,
      content: "c",
      filePaths: [],
      tags: [],
      metadata: {},
    });
  }
  store.close();
  const deps = {
    ...base,
    portableId: (key: string) =>
      key === repo ? pid(PID_A) : pid("pidl_" + "e".repeat(64), false),
  };
  return { server, deps, repo, gone };
}

const noAsk = async () => null;

describe("knowledge push", () => {
  it("should push mappable projects, report unmappable ones, and be idempotent", async () => {
    const { deps, repo, gone } = await setup();
    const first = await runPush(deps, { timeout: "5s" }, noAsk);
    const out = first.lines.join("\n");
    expect(out).toContain(`${repo} → env`);
    expect(out).toContain("queued 2");
    expect(out).toContain(`${gone}: unmappable`);
    expect(first.exitCode).toBe(1);
    const again = await runPush(deps, { timeout: "5s" }, noAsk);
    const out2 = again.lines.join("\n");
    // The repo has no never-remote rows any more: only the unmappable one.
    expect(out2).not.toContain(`${repo} →`);
    expect(out2).toContain(`${gone}: unmappable`);
  });

  it("should push an unmappable project under --map", async () => {
    const { deps, gone } = await setup();
    const r = await runPush(
      deps,
      { timeout: "5s", map: [`${gone}=git@github.com:org/other.git`] },
      noAsk,
    );
    const other = portableIdFromOrigin(
      normalizeRemoteUrl("git@github.com:org/other.git")!,
    );
    const out = r.lines.join("\n");
    expect(out).toContain(`${gone} → env`);
    expect(out).toContain(other);
    expect(r.exitCode).toBe(0);
  });

  it("should change nothing on --dry-run", async () => {
    const { deps, repo } = await setup();
    const r = await runPush(deps, { dryRun: true }, noAsk);
    expect(r.lines.join("\n")).toContain("(dry run)");
    const store = new MemoryStore(deps.dbPath);
    try {
      const rows = store
        .getRawDb()
        .prepare(
          "SELECT COUNT(*) AS n FROM observations WHERE uid IS NOT NULL OR remote_id IS NOT NULL",
        )
        .get() as { n: number };
      expect(rows.n).toBe(0);
    } finally {
      store.close();
    }
    const again = await runPush(deps, { timeout: "5s" }, noAsk);
    expect(again.lines.join("\n")).toContain(`${repo} → env`);
  });

  it("should skip an unresolved project with --non-interactive", async () => {
    const { deps, repo } = await setup({
      servers: [{ name: "other", url: "https://o.example", token: "alice" }],
    });
    const r = await runPush(
      deps,
      { nonInteractive: true, timeout: "1s" },
      async () => {
        throw new Error("must not prompt");
      },
    );
    expect(r.lines.join("\n")).toContain(`${repo}: unresolved`);
    expect(r.exitCode).toBe(1);
  });

  it("should reject a malformed --map", () => {
    expect(() => parseMaps(["no-equals"])).toThrow();
    expect(() => parseMaps(["/k=not a url"])).toThrow();
    expect(parseMaps([`/k=${PID_A}`]).get("/k")).toBe(PID_A);
  });
});
