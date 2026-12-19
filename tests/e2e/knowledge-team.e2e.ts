// Knowledge server E2E — team use (D11), Phase 8.
//
// Two users (static tokens `alice` and `bob`, both read+write on namespace
// `endpoint`) share one project through different checkouts of one origin:
// - A's auto-captured error (Claude Code `tool-failure-observer`) is private:
//   A recalls it, B does not;
// - A's `memory_save` decision is visible to B, attributed to A;
// - `sentinal knowledge promote <id>` makes A's private error visible to B;
// - absolute paths from A's clone arrive repo-relative, and B's identical
//   observation dedupes into A's (all-team agent jobs: auto-capture `team`).
//
// Opt-in: bun run e2e:knowledge

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoRealEscape, snapshotRealDirs } from "./harness/sandbox.ts";
import { knowledgeE2eSkip } from "./knowledge/gate.ts";
import {
  listPhase8Containers,
  startPhase8Postgres,
  type Phase8Postgres,
} from "./knowledge/pg.ts";
import {
  createKnowledgeServer,
  type KnowledgeServer,
} from "./knowledge/server.ts";
import { createJob, type Job } from "./knowledge/job.ts";

const SKIP = await knowledgeE2eSkip();
if (SKIP) console.warn(`[knowledge-team] skipped: ${SKIP}`);

const ORIGIN = "https://github.com/acme/gizmos.git";
const T = 240_000;

/** The id column of the first table row mentioning `needle`. */
export function rowId(table: string, needle: string): string | null {
  for (const line of table.split("\n")) {
    if (!line.includes(needle)) continue;
    const m = /^\|\s*(\d+)\s*\|/.exec(line);
    if (m) return m[1]!;
  }
  return null;
}

const failure = (clone: string, module: string, file: string) => ({
  hook_event_name: "PostToolUseFailure",
  tool_name: "Bash",
  tool_input: { command: "bun run src/server.ts", description: "Run" },
  tool_use_id: `toolu_${module}`,
  error: `Exit code 1\nerror: Cannot find module '${module}' from '${join(clone, file)}'\n\nBun v1.3.10 (macOS arm64)`,
  is_interrupt: false,
});

describe.skipIf(SKIP !== null)("knowledge E2E — team (D11)", () => {
  let realBefore: Record<string, string> = {};
  let root = "";
  let pg: Phase8Postgres | null = null;
  let server: KnowledgeServer | null = null;
  const tokens: Record<string, string> = {};
  const jobs: Job[] = [];

  beforeAll(async () => {
    realBefore = snapshotRealDirs();
    root = mkdtempSync(join(tmpdir(), "p8-team-"));
    pg = await startPhase8Postgres();
    server = await createKnowledgeServer({ pg, db: "team", root });
    for (const who of ["alice", "bob"]) {
      tokens[who] = server.createToken({
        id: who,
        subject: who,
        scopes: ["knowledge:read", "knowledge:write"],
        namespaces: ["endpoint"],
      });
    }
    server.adminOk(["namespaces", "create", "endpoint"]);
    server.adminOk([
      "namespaces",
      "set-rules",
      "endpoint",
      "--origin",
      "github.com/acme/*",
    ]);
    await server.start();
  }, T);

  afterAll(async () => {
    for (const j of jobs.splice(0)) await j.end();
    await server?.dispose();
    pg?.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
    expect(listPhase8Containers().filter((n) => n === pg?.name)).toEqual([]);
    assertNoRealEscape(realBefore);
  }, T);

  const job = async (
    name: string,
    who: string,
    clone: string,
    knowledgeJson?: unknown,
  ) => {
    const j = createJob({
      root,
      name,
      origin: ORIGIN,
      clone,
      env: {
        SENTINAL_KNOWLEDGE_URL: server!.url,
        SENTINAL_KNOWLEDGE_TOKEN: tokens[who],
      },
      knowledgeJson,
    });
    jobs.push(j);
    await j.startSidecar();
    return j;
  };

  it(
    "keeps auto-captured errors private, shares decisions with their author, and promotes on request",
    async () => {
      const a = await job("alice", "alice", join(root, "alice", "gizmos"));
      const b = await job("bob", "bob", join(root, "bob", "work", "gz"));

      // A's auto-captured error → private.
      const hooked = await a.hook(
        "shared",
        "tool-failure-observer",
        failure(a.clone, "zorp-quantum", "src/zorp-loader.ts"),
      );
      expect(hooked.exitCode).toBe(0);
      const where = "content LIKE '%zorp-quantum%'";
      expect(await server!.waitCount(where, [], 1)).toBe(1);
      const [row] = await server!.query<{
        visibility: string;
        author: string;
        content: string;
        title: string;
      }>(
        `SELECT visibility, author, content, title FROM observations WHERE ${where}`,
      );
      expect(row).toMatchObject({
        visibility: "private",
        author: "token:alice",
      });
      // Path normalization (D11): repo-relative on the server, A's absolute
      // checkout path never leaves A's machine.
      expect(row!.content).toContain("src/zorp-loader.ts");
      expect(row!.content).not.toContain(a.clone);
      expect(row!.content).not.toContain(root);
      expect(row!.title).not.toContain(root);

      const mineA = await a.tool("memory_search", {
        query: "zorp-quantum module",
        project: a.clone,
      });
      expect(mineA).toContain("zorp-quantum");
      const notB = await b.tool("memory_search", {
        query: "zorp-quantum module",
        project: b.clone,
      });
      expect(notB).not.toContain("zorp-quantum");

      // A's explicit decision → team, attributed to A.
      const decision = "Gizmos adopt the quasar retry policy for webhooks";
      await a.tool("memory_save", {
        title: decision,
        content:
          "Webhook deliveries retry with the quasar policy (jittered, 6 attempts).",
        type: "decision",
        project: a.clone,
      });
      expect(await server!.waitCount("title = $1", [decision], 1)).toBe(1);
      const seen = await b.tool("memory_search", {
        query: "quasar retry policy webhooks",
        project: b.clone,
      });
      expect(seen).toContain(decision);
      expect(seen).toContain("token:alice");

      // Promote A's private error → B sees it.
      const id = rowId(mineA, "zorp-quantum");
      expect(id).not.toBeNull();
      const promoted = await a.cli(["knowledge", "promote", id!]);
      expect(promoted.exitCode).toBe(0);
      expect(
        (
          await server!.query<{ visibility: string }>(
            `SELECT visibility FROM observations WHERE ${where}`,
          )
        )[0]?.visibility,
      ).toBe("team");
      const afterPromote = await b.tool("memory_search", {
        query: "zorp-quantum module",
        project: b.clone,
      });
      expect(afterPromote).toContain("zorp-quantum");
    },
    T,
  );

  it(
    "dedupes a teammate's identical observation into the first one (all-team agent jobs)",
    async () => {
      const allTeam = { visibility: { autoCapture: "team" } };
      const a = await job(
        "alice-ci",
        "alice",
        join(root, "ci-a", "gizmos"),
        allTeam,
      );
      const b = await job(
        "bob-ci",
        "bob",
        join(root, "ci-b", "x", "gizmos"),
        allTeam,
      );
      expect(a.clone).not.toBe(b.clone);

      const where = "content LIKE '%nebula-shim%'";
      await a.hook(
        "shared",
        "tool-failure-observer",
        failure(a.clone, "nebula-shim", "src/nebula.ts"),
      );
      expect(await server!.waitCount(where, [], 1)).toBe(1);
      await b.hook(
        "shared",
        "tool-failure-observer",
        failure(b.clone, "nebula-shim", "src/nebula.ts"),
      );
      // B's copy carried B's own absolute path; normalized, it signs the same.
      await Bun.sleep(1500);
      expect(await server!.count(where)).toBe(1);
      const [row] = await server!.query<{
        author: string;
        authors: string[];
        visibility: string;
      }>(`SELECT author, authors, visibility FROM observations WHERE ${where}`);
      expect(row).toMatchObject({ author: "token:alice", visibility: "team" });
      expect(row!.authors).toContain("token:bob");
    },
    T,
  );
});
