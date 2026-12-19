/**
 * Phase 6 sync story end to end (Task 15): Phase 2's app behind a real
 * `Bun.serve`, two homes A and B with different workspace paths of the same
 * origin. A's plan reaches B's spec metrics (B's DB has no specs); a server
 * notification reaches B's digest once; A's rows written before routing are
 * pushed and B finds them; A's delete queued under one url and drained under
 * a repointed url is dead-lettered, and the server row stays intact.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import { SpecStore } from "../../spec/store.js";
import { newUuidV7 } from "../protocol/ids.js";
import { makeApp } from "../server/testing/app-fixture.js";
import { clearHttpRegistry } from "./http.js";
import { createKnowledgeClient } from "./index.js";

let tmp = "";
const stores: MemoryStore[] = [];
let srv: ReturnType<typeof Bun.serve> | null = null;
afterEach(() => {
  srv?.stop(true);
  srv = null;
  for (const s of stores.splice(0)) s.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

function checkout(dir: string): string {
  mkdirSync(join(dir, "docs", "plans"), { recursive: true });
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/example-org/shared.git");
  return realpathSync(dir);
}

function client(store: MemoryStore, home: string, url: string, token: string) {
  return createKnowledgeClient({
    store,
    service: new MemoryService(store),
    env: {
      SENTINAL_HOME: home,
      SENTINAL_KNOWLEDGE_URL: url,
      SENTINAL_KNOWLEDGE_TOKEN: token,
    },
    homedir: () => home,
    launchProject: null,
  });
}

const input = (projectPath: string, title: string) => ({
  sessionId: "s",
  projectPath,
  timestamp: Date.now(),
  type: "decision" as const,
  title,
  content: `${title} — details`,
  filePaths: [],
  tags: [],
  metadata: {},
});

const PLAN = `# Shared plan

Status: IN_PROGRESS
Type: Feature

## Progress Tracking

- [x] Task 1: First
- [ ] Task 2: Second
`;

describe("Phase 6 sync end to end", () => {
  it("should carry specs, notifications, pushed rows and dead letters across two homes", async () => {
    tmp = realpathSync(makeTmpDir());
    const { app } = await makeApp();
    const serve = (port = 0) =>
      Bun.serve({ port, hostname: "127.0.0.1", fetch: (r) => app.fetch(r) });
    srv = serve();
    const port = srv.port;
    const url = `http://127.0.0.1:${port}`;
    const repoA = checkout(join(tmp, "alice", "work", "shared"));
    const repoB = checkout(join(tmp, "bob", "src", "shared-checkout"));
    const homeA = join(tmp, "home-a");

    // A's memory from before any knowledge server was configured.
    const storeA = new MemoryStore(":memory:");
    stores.push(storeA);
    for (const t of ["pre-routing one", "pre-routing two"]) {
      storeA.insertObservation(input(repoA, t));
    }
    const storeB = new MemoryStore(":memory:");
    stores.push(storeB);
    const a = client(storeA, homeA, url, "alice");
    const b = client(storeB, join(tmp, "home-b"), url, "bob");
    const routeA = (await a.routeFor(repoA))!;
    const routeB = (await b.routeFor(repoB))!;
    expect(routeA.projectId).toBe(routeB.projectId);

    // 1. Push: rows below the watermark reach the server; B finds them.
    expect(a.operator()!.backfill(repoA, routeA).queued).toBe(2);
    expect(await a.flushAll(5000)).toMatchObject({ remaining: 0 });
    const pushed = await b.search(routeB, "pre-routing", { limit: 5 });
    expect(pushed.map((x) => x.title).sort()).toEqual([
      "pre-routing one",
      "pre-routing two",
    ]);
    expect(JSON.stringify(pushed)).not.toContain(tmp);

    // 2. Specs: A's plan → B's metrics, with no spec in B's DB.
    const slug = "2026-12-18-shared-plan";
    const file = join(repoA, "docs", "plans", `${slug}.md`);
    writeFileSync(file, PLAN);
    new SpecStore(storeA).syncFromPlanFile(file, repoA);
    expect((await a.operator()!.specs(repoA)).synced).toBe(1);
    expect(new SpecStore(storeB).listSpecs(repoB)).toHaveLength(0);
    const metrics = await b.specMetrics(repoB, slug);
    expect(metrics).toMatchObject({
      spec: { title: "Shared plan", status: "IN_PROGRESS" },
      tasks: [
        { position: 1, title: "First", status: "complete" },
        { position: 2, title: "Second", status: "pending" },
      ],
    });

    // 3. A server notification reaches B's digest exactly once.
    const posted = await fetch(
      `${url}/v1/projects/${routeA.projectId}/notifications`,
      {
        method: "POST",
        headers: {
          authorization: "Bearer alice",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          uid: newUuidV7(),
          type: "warning",
          title: "deploy freeze",
          message: "until Monday",
        }),
      },
    );
    expect(posted.status).toBeLessThan(300);
    await b.syncNotifications(repoB);
    await b.syncNotifications(repoB);
    const digest = storeB
      .getNotifications({ projectPath: repoB, unread: true })
      .filter((n) => n.title === "deploy freeze");
    expect(digest).toHaveLength(1);

    // 4. A delete queued offline, drained after the url is repointed →
    //    dead letter; the server row is untouched.
    const w = await a.addObservation(routeA, input(repoA, "keep me"));
    expect(w.remoteId).not.toBeNull();
    srv.stop(true);
    expect(await a.delete(w.id)).toBe(true);
    expect(a.pending()).toBe(1);
    a.stop();
    await a.idle();
    srv = serve(port);
    const a2 = client(storeA, homeA, `http://localhost:${port}`, "alice");
    const f = await a2.flushAll(3000);
    expect(f.deadLettered).toBe(1);
    const dead = a2.deadLetters()!.list();
    expect(dead).toHaveLength(1);
    expect(dead[0]).toMatchObject({ kind: "delete", reason: "url-changed" });
    const still = await b.search(routeB, "keep me", { limit: 5 });
    expect(still.map((x) => x.title)).toContain("keep me");
    a2.stop();
    b.stop();
    await Promise.all([a2.idle(), b.idle()]);
  }, 30_000);
});
