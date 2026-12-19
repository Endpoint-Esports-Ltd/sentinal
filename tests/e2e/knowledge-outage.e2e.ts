// Knowledge server E2E — outages, timeouts and killed jobs (Phase 8).
//
// - Outage: the server is down while job A writes, so the writes queue in
//   the outbox; after recovery `sentinal knowledge flush` drains it, exit 0,
//   with exactly one server row per write.
// - WRITE_TIMEOUT (Phase 4 carry-over): a write the server COMMITTED but
//   answered 503 WRITE_TIMEOUT (test fault proxy) is NOT retried by the
//   write-through call itself (measured): it goes to the outbox, and the
//   replay (background drain / `knowledge flush`) re-sends the SAME uid, so
//   the server keeps one row. Variant 2 holds every write (503) until
//   released, then `knowledge flush` delivers the queued uid.
// - Killed job: job A is SIGKILLed (no session-end, no shutdown flush). With
//   SENTINAL_KNOWLEDGE_OUTBOX_DIR on a surviving directory, the next flush —
//   from a fresh home, same URL and token — delivers everything. Without it,
//   write-through already delivered the writes made before the kill.
//
// Opt-in: bun run e2e:knowledge

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoRealEscape, snapshotRealDirs } from "./harness/sandbox.ts";
import { knowledgeE2eSkip, waitFor } from "./knowledge/gate.ts";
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
import { startFaultProxy, type FaultProxy } from "./knowledge/proxy.ts";

const SKIP = await knowledgeE2eSkip();
if (SKIP) console.warn(`[knowledge-outage] skipped: ${SKIP}`);

const ORIGIN = "https://github.com/acme/ledger.git";
const T = 300_000;

const uidsOf = (bodies: string[]): string[] =>
  bodies.map((b) => String((JSON.parse(b) as { uid?: string }).uid ?? ""));

describe.skipIf(SKIP !== null)("knowledge E2E — outage and killed jobs", () => {
  let realBefore: Record<string, string> = {};
  let root = "";
  let pg: Phase8Postgres | null = null;
  let server: KnowledgeServer | null = null;
  let token = "";
  const jobs: Job[] = [];
  const proxies: FaultProxy[] = [];

  beforeAll(async () => {
    realBefore = snapshotRealDirs();
    root = mkdtempSync(join(tmpdir(), "p8-outage-"));
    pg = await startPhase8Postgres();
    server = await createKnowledgeServer({ pg, db: "outage", root });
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

  // A failed test may leave the server stopped; never cascade into the next.
  beforeEach(async () => {
    if (!server!.running()) await server!.start();
  }, T);

  afterAll(async () => {
    for (const j of jobs.splice(0)) await j.end();
    for (const p of proxies.splice(0)) p.stop();
    await server?.dispose();
    pg?.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
    expect(listPhase8Containers().filter((n) => n === pg?.name)).toEqual([]);
    assertNoRealEscape(realBefore);
  }, T);

  const job = (
    name: string,
    clone: string,
    env: Record<string, string> = {},
  ) => {
    const j = createJob({
      root,
      name,
      origin: ORIGIN,
      clone,
      env: {
        SENTINAL_KNOWLEDGE_URL: server!.url,
        SENTINAL_KNOWLEDGE_TOKEN: token,
        ...env,
      },
    });
    jobs.push(j);
    return j;
  };
  const end = async (j: Job) => {
    await j.end();
    jobs.splice(jobs.indexOf(j), 1);
  };
  const save = (j: Job, title: string) =>
    j.tool("memory_save", {
      title,
      content: `${title} — recorded by job ${j.name}.`,
      type: "decision",
      project: j.clone,
    });

  it(
    "queues writes during an outage and `knowledge flush` drains them without duplicates",
    async () => {
      const a = job("outage-a", join(root, "outage", "ledger"));
      await a.startSidecar();
      await server!.stop();
      const titles = [
        "Ledger outage write one: the osmium rounding rule",
        "Ledger outage write two: the iridium batching rule",
      ];
      for (const t of titles)
        expect(await save(a, t)).toContain("Saved observation #");
      // `status` exits 1 while the server is unreachable (output on stderr).
      const queued = await a.cli(["knowledge", "status"]);
      expect(queued.exitCode).toBe(1);
      expect(queued.stderr).toMatch(/reachable: no/);
      expect(queued.stderr).toMatch(/outbox: 2 queued/);

      await server!.start();
      const flush = await a.cli(["knowledge", "flush", "--timeout", "60s"]);
      expect(flush.exitCode).toBe(0);
      expect(flush.stdout).toMatch(/unsent 0 \(dead letters 0\)/);
      for (const t of titles)
        expect(await server!.count("title = $1", [t])).toBe(1);
      // A second flush has nothing left to send and adds nothing.
      const again = await a.cli(["knowledge", "flush"]);
      expect(again.exitCode).toBe(0);
      expect(again.stdout).toMatch(/sent 0, unsent 0/);
      for (const t of titles)
        expect(await server!.count("title = $1", [t])).toBe(1);
      expect((await a.cli(["knowledge", "status"])).stdout).toMatch(
        /outbox: 0 queued/,
      );
      await end(a);
    },
    T,
  );

  it(
    "retries a write the server committed but answered WRITE_TIMEOUT with the same uid",
    async () => {
      const proxy = await startFaultProxy(server!.url);
      proxies.push(proxy);
      const a = job("timeout-a", join(root, "timeout", "ledger"), {
        SENTINAL_KNOWLEDGE_URL: proxy.url,
      });
      await a.startSidecar();

      // 1. The server COMMITS the write but answers 503 WRITE_TIMEOUT: the
      //    write-through call queues it; the outbox replays the same uid.
      const title = "Ledger WRITE_TIMEOUT retry: the cobalt settlement window";
      proxy.timeoutNextWrite("/observations");
      await save(a, title);
      expect(await server!.waitCount("title = $1", [title], 1)).toBe(1);
      const flushed = await a.cli(["knowledge", "flush", "--timeout", "60s"]);
      expect(flushed.exitCode).toBe(0);
      const sent = proxy
        .forwardedWrites("/observations")
        .filter((b) => b.includes(title));
      expect(sent.length).toBeGreaterThanOrEqual(2);
      const uids = uidsOf(sent);
      expect(uids[0]).toBeTruthy();
      expect(new Set(uids).size).toBe(1);
      expect(await server!.count("title = $1", [title])).toBe(1);

      // 2. Through the outbox: every attempt times out, then flush.
      const queuedTitle = "Ledger WRITE_TIMEOUT outbox: the nickel cutoff rule";
      proxy.holdWrites("/observations");
      await save(a, queuedTitle);
      // Step 1's 503 marks the route down for a backoff window, so this save
      // may skip the network and queue at once; either the write-through or
      // the background drain's next attempt then reaches the proxy.
      const heldNow = () =>
        uidsOf(
          proxy
            .heldWrites("/observations")
            .filter((x) => x.includes(queuedTitle)),
        );
      await waitFor(
        () => heldNow().length > 0,
        "a held WRITE_TIMEOUT attempt",
        120_000,
      );
      const held = heldNow();
      expect(held.length).toBeGreaterThan(0);
      expect(new Set(held).size).toBe(1);
      expect(await server!.count("title = $1", [queuedTitle])).toBe(0);
      proxy.setMode("pass");
      const flush = await a.cli(["knowledge", "flush", "--timeout", "60s"]);
      expect(flush.exitCode).toBe(0);
      expect(await server!.count("title = $1", [queuedTitle])).toBe(1);
      const delivered = uidsOf(
        proxy
          .forwardedWrites("/observations")
          .filter((b) => b.includes(queuedTitle)),
      );
      expect(delivered.length).toBeGreaterThan(0);
      expect(new Set(delivered)).toEqual(new Set(held));
      await end(a);
    },
    T,
  );

  it(
    "delivers a SIGKILLed job's queued writes from a surviving outbox dir",
    async () => {
      const volume = join(root, "volume");
      mkdirSync(volume, { recursive: true });
      const clone = join(root, "killed", "ledger");
      const env = { SENTINAL_KNOWLEDGE_OUTBOX_DIR: volume };
      const a = job("killed-a", clone, env);
      await a.startSidecar();
      await server!.stop();
      const titles = [
        "Ledger killed job one: the tungsten audit trail",
        "Ledger killed job two: the hafnium export format",
      ];
      for (const t of titles) await save(a, t);
      await a.kill9(); // no session-end hook, no shutdown flush
      await end(a); // the ephemeral home is gone; the volume and checkout survive
      await server!.start();
      for (const t of titles)
        expect(await server!.count("title = $1", [t])).toBe(0);

      const next = job("killed-next", clone, env);
      const flush = await next.cli(["knowledge", "flush", "--timeout", "60s"]);
      expect(flush.exitCode).toBe(0);
      expect(flush.stdout).toMatch(/dead letters 0/);
      for (const t of titles)
        expect(await server!.count("title = $1", [t])).toBe(1);
      await end(next);
    },
    T,
  );

  it(
    "keeps a SIGKILLed job's earlier writes through write-through alone",
    async () => {
      const a = job("wt-a", join(root, "wt", "ledger"));
      const title = "Ledger write-through before kill: the gallium fee table";
      await save(a, title);
      expect(await server!.waitCount("title = $1", [title], 1)).toBe(1);
      await a.kill9();
      await end(a);
      expect(await server!.count("title = $1", [title])).toBe(1);

      const b = job("wt-b", join(root, "wt-b", "ledger-2"));
      await b.startSidecar();
      const found = await b.tool("memory_search", {
        query: "gallium fee table",
        project: b.clone,
      });
      expect(found).toContain(title);
      await end(b);
    },
    T,
  );
});
