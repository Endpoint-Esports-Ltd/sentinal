import { describe, it, expect, afterEach } from "bun:test";
import { MemoryStore } from "../../memory/store.js";
import { PID_A, obs } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import { remoteMaintain } from "./admin.js";

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

async function setup(token: string, routes = [["/repo", "env", PID_A]]) {
  const server = await fakeServer();
  await server.call("POST", `/v1/projects/${PID_A}/observations`, {
    as: "alice",
    body: obs(),
  });
  const store = new MemoryStore(":memory:");
  stores.push(store);
  const db = store.getRawDb();
  for (const [path, route, pid] of routes) {
    db.prepare("INSERT INTO knowledge_sync_state VALUES (?, ?, ?, 0, 1)").run(
      path!,
      route!,
      pid!,
    );
  }
  const deps = {
    db,
    env: {
      SENTINAL_HOME: "/nonexistent-home",
      SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
      SENTINAL_KNOWLEDGE_TOKEN: token,
    },
    fetch: server.fetch,
    sleep: async () => {},
    readFile: () => null,
    homedir: () => "/nonexistent-home",
  };
  return { server, deps };
}

describe("remoteMaintain", () => {
  it("should run the action on every routed project for an admin", async () => {
    const { server, deps } = await setup("admin");
    const decay = await remoteMaintain({ ...deps, action: "decay" });
    expect(decay).toHaveLength(1);
    expect(decay[0]).toContain("env");
    expect(decay[0]).toContain("/repo");
    expect(decay[0]).toMatch(/decay: \d+ row/);
    const prune = await remoteMaintain({
      ...deps,
      action: "prune",
      threshold: 0.5,
      dryRun: true,
    });
    expect(prune[0]).toMatch(/would prune \d+ row/);
    const stats = await remoteMaintain({ ...deps, action: "stats" });
    expect(stats[0]).toContain("total 1");
    expect(
      server.calls.filter((c) => c.endsWith("/admin/maintain")),
    ).toHaveLength(3);
  });

  it("should say knowledge:admin is required for a non-admin", async () => {
    const { deps } = await setup("alice");
    const r = await remoteMaintain({ ...deps, action: "decay" });
    expect(r[0]).toContain("requires knowledge:admin on env");
  });

  it("should fall back to read stats for a non-admin", async () => {
    const { deps } = await setup("alice");
    const r = await remoteMaintain({ ...deps, action: "stats" });
    expect(r[0]).toContain("total 1");
  });

  it("should report an unreachable server and an unconfigured route", async () => {
    const { server, deps } = await setup("admin", [
      ["/repo", "env", PID_A],
      ["/gone", "team", PID_A],
    ]);
    server.setDown(true);
    const r = await remoteMaintain({ ...deps, action: "decay" });
    expect(r.find((l) => l.includes("/repo"))).toContain("unreachable");
    expect(r.find((l) => l.includes("/gone"))).toContain("not configured");
  });

  it("should return nothing without routed projects", async () => {
    const { deps } = await setup("admin", []);
    expect(await remoteMaintain({ ...deps, action: "decay" })).toEqual([]);
  });
});
