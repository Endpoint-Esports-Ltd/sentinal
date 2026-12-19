/**
 * End-to-end client cycle over real HTTP (Phase 5, Task 10): Phase 2's app
 * behind `Bun.serve`, two clients with their own SENTINAL_HOME and checkouts
 * of the same origin, an outage that queues writes, and a flush after the
 * server returns.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import { makeApp } from "../server/testing/app-fixture.js";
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
});

function checkout(dir: string): string {
  mkdirSync(dir, { recursive: true });
  const git = (...args: string[]) =>
    Bun.spawnSync(["git", ...args], { cwd: dir, stdout: "ignore" });
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/example-org/shared.git");
  return realpathSync(dir);
}

function client(home: string, url: string, token: string) {
  const store = new MemoryStore(":memory:");
  stores.push(store);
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

describe("knowledge client end to end", () => {
  it("should share team memory across clients and flush writes queued during an outage", async () => {
    tmp = realpathSync(makeTmpDir());
    const { app } = await makeApp();
    const serve = (port = 0) =>
      Bun.serve({ port, hostname: "127.0.0.1", fetch: (r) => app.fetch(r) });
    srv = serve();
    const port = srv.port;
    const url = `http://127.0.0.1:${port}`;
    const repoA = checkout(join(tmp, "alice", "work", "shared"));
    const repoB = checkout(join(tmp, "bob", "src", "shared-checkout"));
    const a = client(join(tmp, "home-a"), url, "alice");
    const b = client(join(tmp, "home-b"), url, "bob");

    const routeA = (await a.routeFor(repoA))!;
    const routeB = (await b.routeFor(repoB))!;
    expect(routeA.projectId).toBe(routeB.projectId);

    const w = await a.addObservation(routeA, input(repoA, "team decision"));
    expect(w.remoteId).not.toBeNull();
    const seen = await b.search(routeB, "team decision", { limit: 5 });
    expect(seen[0]).toMatchObject({ title: "team decision", author: "alice" });

    srv.stop(true);
    const q = await a.addObservation(routeA, input(repoA, "written offline"));
    expect(q.remoteId).toBeNull();
    expect(a.pending()).toBe(1);

    srv = serve(port);
    expect(await a.flushAll(5000)).toMatchObject({ sent: 1, remaining: 0 });
    const after = await b.search(routeB, "written offline", { limit: 5 });
    expect(after.map((x) => x.title)).toContain("written offline");
  }, 30_000);
});
