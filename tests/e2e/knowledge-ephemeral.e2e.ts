// Knowledge server E2E — ephemeral agent jobs (Phase 8 of
// docs/plans/2026-12-18-distributed-knowledge-server.md).
//
// The master plan's goal, end to end: job A runs with a fresh SENTINAL_HOME
// and a clone at path X and records memory; job A's home is then thrown away
// (an ephemeral agent). Job B runs with another fresh home and a clone of the
// same origin at path Y, and recalls A's memory at session start (the Claude
// Code `memory-restore` hook) and through `memory_search` (MCP). Everything
// runs through real processes: a Postgres in a phase8- container, the real
// `knowledge-server` CLI, and the compiled `dist/sentinal` in sandboxes.
//
// Opt-in (never in a bare `bun test`): bun run e2e:knowledge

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
if (SKIP) console.warn(`[knowledge-ephemeral] skipped: ${SKIP}`);

const ORIGIN = "https://github.com/acme/widgets.git";
const T = 240_000;

describe.skipIf(SKIP !== null)("knowledge E2E — ephemeral jobs", () => {
  let realBefore: Record<string, string> = {};
  let root = "";
  let pg: Phase8Postgres | null = null;
  let server: KnowledgeServer | null = null;
  let token = "";
  const jobs: Job[] = [];

  beforeAll(async () => {
    realBefore = snapshotRealDirs();
    root = mkdtempSync(join(tmpdir(), "p8-ephemeral-"));
    pg = await startPhase8Postgres();
    server = await createKnowledgeServer({ pg, db: "ephemeral", root });
    token = server.createToken({
      id: "agents",
      subject: "agents",
      scopes: ["knowledge:read", "knowledge:write"],
      namespaces: ["endpoint"],
    });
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

  const job = (name: string, clone: string) => {
    const j = createJob({
      root,
      name,
      origin: ORIGIN,
      clone,
      env: {
        SENTINAL_KNOWLEDGE_URL: server!.url,
        SENTINAL_KNOWLEDGE_TOKEN: token,
      },
    });
    jobs.push(j);
    return j;
  };

  it(
    "job B recalls job A's memory at session start and through memory_search",
    async () => {
      const title = "Widgets use the zircon cache layer for pricing lookups";
      const content =
        "Decision: pricing lookups go through the zircon cache layer; never call the pricing API directly.";

      // ── Job A: fresh home, clone at path X ──
      const a = job("a", join(root, "a", "work", "widgets"));
      const saved = await a.tool("memory_save", {
        title,
        content,
        type: "decision",
        project: a.clone,
      });
      expect(saved).toContain("Saved observation #");
      // Write-through: the row is on the server before A's job ends.
      expect(await server!.waitCount("title = $1", [title], 1)).toBe(1);
      await a.end(); // ephemeral: A's home and sidecar are gone
      jobs.splice(jobs.indexOf(a), 1);

      // ── Job B: another fresh home, same origin at path Y ──
      const b = job("b", join(root, "b", "src", "widgets-checkout"));
      expect(b.home).not.toBe(a.home);
      expect(b.clone).not.toBe(a.clone);
      await b.startSidecar();
      // Nothing local: B's own DB has never seen A's row.
      expect(b.hasLocalDb()).toBe(true); // the check below reads a real DB
      expect(b.localTitles()).not.toContain(title);

      // Session start (Claude Code SessionStart → session-start + memory-restore).
      const started = await b.hook("shared", "session-start", {
        hook_event_name: "SessionStart",
        source: "startup",
      });
      expect(started.exitCode).toBe(0);
      // A routed project raises no knowledge notice in the digest.
      expect(started.stdout).not.toContain("Knowledge server:");
      const restore = await b.hook("shared", "memory-restore", {
        hook_event_name: "SessionStart",
        source: "startup",
      });
      expect(restore.exitCode).toBe(0);
      expect(restore.stdout).toContain("zircon cache layer");

      // On-demand search (MCP memory_search) — answered by the server, which
      // is the only place an author is set.
      const found = await b.tool("memory_search", {
        query: "zircon cache pricing",
        project: b.clone,
      });
      expect(found).toContain(title);
      expect(found).toContain("token:agents");
      // Exactly one row on the server: nothing was duplicated by B's reads.
      expect(await server!.count("title = $1", [title])).toBe(1);
    },
    T,
  );
});
