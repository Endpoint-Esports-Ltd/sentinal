/**
 * Memory routes for a routed project go to the knowledge server; every other
 * project keeps the local path (Phase 5, Task 8).
 */
import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import { MemoryStore } from "../memory/store.js";
import { MemoryService } from "../memory/service.js";
import { SpecStore } from "../spec/store.js";
import { WorktreeStore } from "../worktree/store.js";
import { HANDLE_BASE } from "../memory/migrations-v17.js";
import type { PortableProjectId } from "../project/portable-id.js";
import { PID_A, obs } from "../knowledge/server/testing/app-fixture.js";
import { fakeServer } from "../knowledge/client/fake-server.js";
import {
  attachKnowledge,
  detachKnowledge,
  knowledgeClient,
} from "./knowledge-context.js";
import { handleSidecarRequest } from "./routes.js";
import type { SidecarContext } from "./server.js";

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

let tmp = "";
let repo = "";
let other = "";
let ctx: SidecarContext;
let server: Awaited<ReturnType<typeof fakeServer>>;

async function call(path: string, body?: unknown): Promise<any> {
  const res = await handleSidecarRequest(
    new Request(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    ctx,
  );
  const json = (await res.json()) as { ok: boolean; data?: any };
  expect(json.ok).toBe(true);
  return json.data;
}

const add = (projectPath: string, title: string) =>
  call("/observation", {
    sessionId: "s1",
    projectPath,
    type: "decision",
    title,
    content: `${title} body`,
  });

const useCount = (id: number) =>
  (
    ctx.store
      .getRawDb()
      .prepare("SELECT use_count AS n FROM observations WHERE id = ?")
      .get(id) as { n: number }
  ).n;

beforeEach(async () => {
  tmp = realpathSync(makeTmpDir());
  repo = join(tmp, "repo");
  other = join(tmp, "other");
  mkdirSync(repo);
  mkdirSync(other);
  server = await fakeServer();
  const store = new MemoryStore(":memory:");
  ctx = {
    store,
    service: new MemoryService(store),
    specStore: new SpecStore(store),
    wtStore: new WorktreeStore(store),
  };
  attachKnowledge(ctx, {
    env: {
      SENTINAL_HOME: tmp,
      SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
      SENTINAL_KNOWLEDGE_TOKEN: "alice",
    },
    fetch: server.fetch,
    sleep: async () => {},
    readFile: () => null,
    homedir: () => tmp,
    portableId: (key) =>
      key === repo ? pid(PID_A) : pid("pidl_" + "e".repeat(64), false),
    launchProject: null,
    prefetch: false,
  });
});

afterEach(() => {
  detachKnowledge(ctx);
  ctx.store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("memory routes with a knowledge server", () => {
  it("should write a routed project remotely and another project locally", async () => {
    const routed = await add(repo, "remote decision");
    expect(routed.id).toBeGreaterThanOrEqual(HANDLE_BASE);
    expect(typeof routed.remoteId).toBe("number");
    server.calls.length = 0;
    const local = await add(other, "local decision");
    expect(local.id).toBeLessThan(HANDLE_BASE);
    expect(server.calls.filter((c) => !c.includes("/v1/meta"))).toEqual([]);
  });

  it("should search remotely for a routed project only", async () => {
    await add(repo, "sqlite remote");
    await add(other, "sqlite local");
    const r = await call("/memory/search", { query: "sqlite", project: repo });
    expect(r.map((x: any) => x.title)).toEqual(["sqlite remote"]);
    expect(r[0].remote).toBe(true);
    const l = await call("/memory/search", { query: "sqlite", project: other });
    expect(l.map((x: any) => x.title)).toEqual(["sqlite local"]);
  });

  it("should restore context from the server for a routed project", async () => {
    await add(repo, "context decision");
    const r = await call(`/context?project=${encodeURIComponent(repo)}`);
    expect(r.hasMemory).toBe(true);
    expect(r.markdown).toContain("context decision");
  });

  it("should get, update, timeline and delete handles and keep local ids local", async () => {
    const h = await add(repo, "handle row");
    const l = await add(other, "local row");
    const got = await call("/memory/get", { ids: [h.id, l.id] });
    expect(got.map((o: any) => o.title)).toEqual(["handle row", "local row"]);
    const t = await call("/memory/timeline", { anchor: h.id, depth: 2 });
    expect(t.entries.some((e: any) => e.isAnchor && e.id === h.id)).toBe(true);
    const u = await call("/memory/update", { id: h.id, title: "renamed" });
    expect(u.title).toBe("renamed");
    expect((await call("/memory/delete", { id: h.id })).deleted).toBe(true);
    expect(server.calls.some((c) => c.startsWith("DELETE"))).toBe(true);
  });
});

describe("usage recording", () => {
  it("should record use of ids rendered by a local /context", async () => {
    const l = await add(other, "local context row");
    await call(`/context?project=${encodeURIComponent(other)}`);
    ctx.service.flushUsage();
    expect(useCount(l.id)).toBe(1);
  });

  it("should record search hits only with recordUse", async () => {
    const l = await add(other, "sqlite usage");
    await call("/memory/search", { query: "sqlite", project: other });
    ctx.service.flushUsage();
    expect(useCount(l.id)).toBe(0);
    await call("/memory/search", {
      query: "sqlite",
      project: other,
      recordUse: true,
    });
    ctx.service.flushUsage();
    expect(useCount(l.id)).toBe(1);
  });
});

describe("team features through the sidecar (Phase 6)", () => {
  const remoteRow = async (id: number) => {
    const res = await server.call(
      "GET",
      `/v1/projects/${PID_A}/observations?ids=${id}`,
      { as: "alice" },
    );
    return ((await res.json()) as { observations: any[] }).observations[0];
  };

  it("should pass visibility and shared on /observation to the server", async () => {
    const w = await call("/observation", {
      sessionId: "s1",
      projectPath: repo,
      type: "decision",
      title: "private shared",
      content: "c",
      visibility: "private",
      shared: true,
    });
    expect(await remoteRow(w.remoteId)).toMatchObject({
      visibility: "private",
      shared: true,
    });
  });

  it("should keep an explicit visibility on a local-only row", async () => {
    const w = await call("/observation", {
      sessionId: "s1",
      projectPath: other,
      type: "decision",
      title: "local private",
      content: "c",
      visibility: "private",
    });
    const row = ctx.store
      .getRawDb()
      .prepare("SELECT visibility FROM observations WHERE id = ?")
      .get(w.id) as { visibility: string | null };
    expect(row.visibility).toBe("private");
    expect(w.visibility).toBeUndefined();
  });

  it("should share and promote a handle through /memory/share", async () => {
    const w = await call("/observation", {
      sessionId: "s1",
      projectPath: repo,
      type: "decision",
      title: "to share",
      content: "c",
      visibility: "private",
    });
    expect(await call("/memory/share", { id: w.id, shared: true })).toEqual({
      status: "promoted+shared",
    });
    expect(await remoteRow(w.remoteId)).toMatchObject({
      visibility: "team",
      shared: true,
    });
    const local = await add(other, "local only");
    expect(await call("/memory/share", { id: local.id })).toEqual({
      status: "local",
    });
  });

  it("should apply the author filter on remote search and timeline", async () => {
    const mine = await add(repo, "sqlite mine");
    await server.call("POST", `/v1/projects/${PID_A}/observations`, {
      as: "bob",
      body: obs({ title: "sqlite theirs" }),
    });
    const r = await call("/memory/search", {
      query: "sqlite",
      project: repo,
      author: "alice",
    });
    expect(r.map((x: any) => x.title)).toEqual(["sqlite mine"]);
    const t = await call("/memory/timeline", {
      anchor: mine.id,
      depth: 5,
      author: "alice",
    });
    expect(t.entries.map((x: any) => x.title)).toEqual(["sqlite mine"]);
  });

  it("should record remote use of hits with recordUse", async () => {
    await add(repo, "usage hit");
    server.calls.length = 0;
    await call("/memory/search", {
      query: "usage",
      project: repo,
      recordUse: true,
    });
    await knowledgeClient(ctx)!.idle();
    expect(server.calls).toContain(`POST /v1/projects/${PID_A}/usage`);
    expect(server.calls).not.toContain(
      `GET /v1/projects/${PID_A}/observations`,
    );
  });
});
