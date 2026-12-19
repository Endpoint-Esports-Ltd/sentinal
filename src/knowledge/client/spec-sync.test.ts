import { describe, it, expect, afterEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MemoryStore } from "../../memory/store.js";
import { SpecStore } from "../../spec/store.js";
import { UUIDV7_RE } from "../protocol/index.js";
import { PID_A, obs } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import { KnowledgeHttp } from "./http.js";
import { eventUid, remoteSpecMetrics, syncSpecs } from "./spec-sync.js";

let tmp = "";
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

const plan = (status: string) => `# Plan A

Status: ${status}
Type: Feature

## Progress Tracking

- [ ] Task 1: First
- [x] Task 2: Second
`;

async function setup() {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "spec-sync-")));
  const repo = join(tmp, "repo");
  mkdirSync(join(repo, "docs", "plans"), { recursive: true });
  const file = join(repo, "docs", "plans", "2026-01-01-plan-a.md");
  writeFileSync(file, plan("IN_PROGRESS"));
  const server = await fakeServer();
  const store = new MemoryStore(":memory:");
  stores.push(store);
  const specs = new SpecStore(store);
  const http = new KnowledgeHttp(
    { name: "team", url: "http://k" },
    () => "alice",
    {
      fetch: server.fetch,
      sleep: async () => {},
    },
  );
  // The project is assigned on the server (spec writes never assign).
  await http.createObservation(PID_A, obs());
  const db = store.getRawDb();
  db.prepare(
    "INSERT INTO knowledge_sync_state VALUES (?, 'team', ?, 0, 1)",
  ).run(repo, PID_A);
  const deps = {
    db,
    home: tmp,
    route: async (key: string) =>
      key === repo
        ? { route: "team", projectId: PID_A, http, scope: "s1" }
        : null,
  };
  return { server, store, specs, http, db, deps, repo, file };
}

const puts = (calls: string[]) =>
  calls.filter((c) => c.startsWith("PUT ") && c.includes("/specs/")).length;

describe("syncSpecs", () => {
  it("should push a changed snapshot once and nothing when unchanged", async () => {
    const { server, specs, deps, repo, file, http } = await setup();
    specs.syncFromPlanFile(file, repo);
    expect((await syncSpecs(deps)).pending).toBe(0);
    expect(puts(server.calls)).toBe(1);
    const got = await http.specMetrics(PID_A, "2026-01-01-plan-a");
    expect(got.spec?.title).toBe("Plan A");
    expect(got.tasks.map((t) => t.status)).toEqual(["pending", "complete"]);

    await syncSpecs(deps);
    expect(puts(server.calls)).toBe(1);

    writeFileSync(file, plan("COMPLETE"));
    specs.syncFromPlanFile(file, repo);
    await syncSpecs(deps);
    expect(puts(server.calls)).toBe(2);
  });

  it("should post events once and replay a lost watermark as duplicates", async () => {
    const { server, store, specs, deps, repo, file, db } = await setup();
    const spec = specs.syncFromPlanFile(file, repo);
    store.logSpecEvent({
      specId: spec.key!,
      eventType: "task_update",
      details: { file: join(repo, "src", "a.ts") },
    });
    await syncSpecs(deps);
    const posts = () =>
      server.calls.filter((c) => c.endsWith("/events") && c.startsWith("POST"));
    expect(posts()).toHaveLength(1);
    await syncSpecs(deps);
    expect(posts()).toHaveLength(1);
    db.run("UPDATE knowledge_spec_sync SET event_watermark = 0");
    await syncSpecs(deps);
    expect(posts()).toHaveLength(2);
    const ev = await server.call(
      "GET",
      `/v1/projects/${PID_A}/specs/2026-01-01-plan-a/events`,
      { as: "alice" },
    );
    const body = (await ev.json()) as {
      events: Array<{ payload: Record<string, unknown> }>;
    };
    expect(body.events).toHaveLength(1);
    expect(JSON.stringify(body.events)).not.toContain(tmp);
  });

  it("should skip an unassigned project silently and keep it pending", async () => {
    const { specs, deps, repo, file, db } = await setup();
    db.run(
      "UPDATE knowledge_sync_state SET project_id = 'pid1_" +
        "b".repeat(64) +
        "'",
    );
    const pid = "pid1_" + "b".repeat(64);
    const r = await syncSpecs({
      ...deps,
      route: async () => ({ ...(await deps.route(repo))!, projectId: pid }),
    });
    specs.syncFromPlanFile(file, repo);
    const r2 = await syncSpecs({
      ...deps,
      route: async () => ({ ...(await deps.route(repo))!, projectId: pid }),
    });
    expect(r.pending).toBe(0);
    expect(r2.pending).toBe(1);
  });

  it("should stop for a route that is down and report the spec pending", async () => {
    const { server, specs, deps, repo, file } = await setup();
    specs.syncFromPlanFile(file, repo);
    server.setDown(true);
    expect((await syncSpecs(deps)).pending).toBe(1);
    server.setDown(false);
    expect((await syncSpecs(deps)).pending).toBe(0);
  });

  it("should sync an extra project key that has no sync state yet", async () => {
    const { server, specs, deps, repo, file, db } = await setup();
    db.run("DELETE FROM knowledge_sync_state");
    specs.syncFromPlanFile(file, repo);
    await syncSpecs(deps, { projectKey: repo });
    expect(puts(server.calls)).toBe(1);
  });
});

describe("eventUid", () => {
  it("should be a deterministic UUIDv7 carrying the event time", () => {
    const a = eventUid(PID_A, "s", 7, 1_700_000_000_000);
    expect(a).toMatch(UUIDV7_RE);
    expect(eventUid(PID_A, "s", 7, 1_700_000_000_000)).toBe(a);
    expect(eventUid(PID_A, "s", 8, 1_700_000_000_000)).not.toBe(a);
    expect(parseInt(a.replace(/-/g, "").slice(0, 12), 16)).toBe(
      1_700_000_000_000,
    );
  });
});

describe("remoteSpecMetrics", () => {
  it("should read the server's metrics, or null when it has none", async () => {
    const { specs, deps, repo, file } = await setup();
    expect(await remoteSpecMetrics(deps, repo, "2026-01-01-plan-a")).toBeNull();
    specs.syncFromPlanFile(file, repo);
    await syncSpecs(deps);
    const m = await remoteSpecMetrics(deps, repo, "2026-01-01-plan-a");
    expect(m?.spec?.title).toBe("Plan A");
    expect(await remoteSpecMetrics(deps, "/elsewhere", "x")).toBeNull();
  });
});
