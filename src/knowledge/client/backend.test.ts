import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import { HANDLE_BASE } from "../../memory/migrations-v17.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import { PID_A } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import { clearHttpRegistry } from "./http.js";
import { createKnowledgeClient, type KnowledgeClient } from "./index.js";

let tmp = "";
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

const pid = (id: string) =>
  ({
    id,
    source: "origin",
    displayName: "github.com/org/repo",
    portable: true,
    forkAmbiguous: false,
    idFile: "absent",
    warnings: [],
  }) as PortableProjectId;

async function setup() {
  tmp = realpathSync(makeTmpDir());
  const server = await fakeServer();
  const headers: Array<{ path: string; inm: string | null }> = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const req =
      input instanceof Request
        ? new Request(input, init)
        : new Request(String(input), init);
    headers.push({
      path: new URL(req.url).pathname,
      inm: req.headers.get("if-none-match"),
    });
    return server.fetch(req);
  };
  const store = new MemoryStore(":memory:");
  stores.push(store);
  const service = new MemoryService(store);
  let clock = Date.now();
  const client = createKnowledgeClient({
    store,
    service,
    env: {
      SENTINAL_HOME: tmp,
      SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
      SENTINAL_KNOWLEDGE_TOKEN: "alice",
    },
    fetch,
    now: () => clock,
    sleep: async () => {},
    portableId: () => pid(PID_A),
    readFile: () => null,
    homedir: () => tmp,
    notify: () => {},
    launchProject: "/repo",
  });
  const advance = (ms: number) => {
    clock += ms;
  };
  return { server, store, service, client, headers, advance };
}

const input = (title: string, content = "body text") => ({
  sessionId: "s1",
  projectPath: "/repo",
  timestamp: Date.now(),
  type: "decision" as const,
  title,
  content,
  filePaths: [],
  tags: [],
  metadata: {},
});

async function routed(client: KnowledgeClient) {
  const r = await client.routeFor("/repo", "/repo");
  expect(r).not.toBeNull();
  return r!;
}

describe("createKnowledgeClient", () => {
  it("should be disabled with no server and do no I/O", () => {
    const store = new MemoryStore(":memory:");
    stores.push(store);
    let calls = 0;
    const c = createKnowledgeClient({
      store,
      service: new MemoryService(store),
      env: {},
      fetch: async () => {
        calls++;
        return new Response("");
      },
      readFile: () => null,
      homedir: () => "/nowhere",
    });
    expect(c.enabled).toBe(false);
    expect(calls).toBe(0);
  });
});

describe("RemoteKnowledgeBackend writes", () => {
  it("should add remotely with a handle and keep uid + remote_id locally", async () => {
    const { client, store } = await setup();
    const route = await routed(client);
    const r = await client.addObservation(route, input("use sqlite-vec"));
    expect(r.id).toBeGreaterThanOrEqual(HANDLE_BASE);
    expect(typeof r.remoteId).toBe("number");
    const local = store
      .getRawDb()
      .prepare("SELECT uid, remote_id FROM observations WHERE id = ?")
      .get(r.localId) as { uid: string; remote_id: number };
    expect(local.uid).toBeTruthy();
    expect(local.remote_id).toBe(r.remoteId!);
    const [remote] = await client.get([r.id]);
    expect(remote).toMatchObject({
      id: r.id,
      remoteId: r.remoteId,
      title: "use sqlite-vec",
      author: "alice",
      visibility: "team",
    });
  });

  it("should queue a write while the server is down and cancel it on delete", async () => {
    const { client, server } = await setup();
    const route = await routed(client);
    server.setDown(true);
    const r = await client.addObservation(route, input("queued one"));
    expect(r.id).toBeGreaterThanOrEqual(HANDLE_BASE);
    expect(r.remoteId).toBeNull();
    expect(client.pending()).toBe(1);
    server.calls.length = 0;
    expect(await client.delete(r.id)).toBe(true);
    expect(client.pending()).toBe(0);
    expect(server.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
  });

  it("should never send a remote DELETE for a server-deduplicated handle", async () => {
    const { client, server, store } = await setup();
    const route = await routed(client);
    const r = await client.addObservation(route, input("shared row"));
    store
      .getRawDb()
      .prepare("UPDATE knowledge_handles SET shared = 1 WHERE handle = ?")
      .run(r.id);
    server.calls.length = 0;
    expect(await client.delete(r.id)).toBe(true);
    expect(server.calls.filter((c) => c.startsWith("DELETE"))).toEqual([]);
  });

  it("should update a handle remotely", async () => {
    const { client } = await setup();
    const route = await routed(client);
    const r = await client.addObservation(route, input("old title"));
    const u = await client.update(r.id, { title: "new title" });
    expect(u?.title).toBe("new title");
    const [remote] = await client.get([r.id]);
    expect(remote!.title).toBe("new title");
  });
});

describe("handle scope", () => {
  it("should refuse to update or delete a handle issued to another principal", async () => {
    const { client, server, store } = await setup();
    const route = await routed(client);
    const r = await client.addObservation(route, input("someone else's"));
    store
      .getRawDb()
      .prepare("UPDATE knowledge_handles SET scope = 'other' WHERE handle = ?")
      .run(r.id);
    server.calls.length = 0;
    expect(await client.update(r.id, { title: "hijack" })).toBeNull();
    expect(await client.delete(r.id)).toBe(false);
    expect(
      server.calls.filter(
        (c) => c.startsWith("PATCH") || c.startsWith("DELETE"),
      ),
    ).toEqual([]);
    expect(store.getObservation(r.localId)?.title).toBe("someone else's");
  });

  it("should keep the local row when the server refuses a delete or update", async () => {
    const { client, server, store } = await setup();
    const route = await routed(client);
    const r = await client.addObservation(route, input("kept"));
    server.failNext(403);
    expect(await client.delete(r.id)).toBe(false);
    expect(store.getObservation(r.localId)).not.toBeNull();
    server.failNext(403);
    expect(await client.update(r.id, { title: "nope" })).toBeNull();
    expect(store.getObservation(r.localId)?.title).toBe("kept");
  });
});

describe("RemoteKnowledgeBackend get", () => {
  it("should keep local ids local even when a remote id is equal", async () => {
    const { client, server, service } = await setup();
    const route = await routed(client);
    const r = await client.addObservation(route, input("remote one"));
    const local = service.addObservation({
      ...input("purely local"),
      projectPath: "/other",
    });
    expect(local.id).toBeLessThan(HANDLE_BASE);
    server.calls.length = 0;
    const got = await client.get([local.id]);
    expect(got.map((o) => o.title)).toEqual(["purely local"]);
    expect(server.calls).toEqual([]);
    expect(r.remoteId).toBeDefined();
  });

  it("should omit unknown handles", async () => {
    const { client } = await setup();
    expect(await client.get([HANDLE_BASE + 12345])).toEqual([]);
  });
});

describe("RemoteKnowledgeBackend search", () => {
  it("should return remote hits as handles", async () => {
    const { client } = await setup();
    const route = await routed(client);
    const r = await client.addObservation(route, input("sqlite loader fix"));
    const hits = await client.search(route, "sqlite", { limit: 10 });
    expect(hits[0]).toMatchObject({
      id: r.id,
      remoteId: r.remoteId,
      remote: true,
      author: "alice",
    });
  });

  it("should fall back to cached + local results offline, with pending writes once", async () => {
    const { client, server } = await setup();
    const route = await routed(client);
    await client.addObservation(route, input("sqlite loader fix"));
    await client.search(route, "sqlite", { limit: 10 });
    server.setDown(true);
    await client.addObservation(route, input("sqlite pending note"));
    const t0 = Date.now();
    const hits = await client.search(route, "sqlite", { limit: 10 });
    expect(Date.now() - t0).toBeLessThan(1000);
    const titles = hits.map((h) => h.title).sort();
    expect(titles).toEqual(["sqlite loader fix", "sqlite pending note"]);
  });

  it("should merge pending writes into online results once", async () => {
    const { client, server, advance } = await setup();
    const route = await routed(client);
    server.setDown(true);
    await client.addObservation(route, input("sqlite pending note"));
    server.setDown(false);
    advance(120_000);
    const hits = await client.search(route, "sqlite", { limit: 10 });
    expect(hits.map((h) => h.title)).toEqual(["sqlite pending note"]);
  });
});

describe("RemoteKnowledgeBackend context", () => {
  it("should serve the cache and revalidate with If-None-Match", async () => {
    const { client, headers } = await setup();
    const route = await routed(client);
    await client.addObservation(route, input("context decision"));
    const first = await client.context(route, { workspace: "/repo" });
    expect(first.hasMemory).toBe(true);
    expect(first.markdown).toContain("## Sentinal Memory Context");
    expect(first.markdown).toContain("context decision");
    const handleLine = first.markdown
      .split("\n")
      .find((l) => /^#\d+ \[/.test(l));
    expect(Number(handleLine!.match(/^#(\d+)/)![1])).toBeGreaterThanOrEqual(
      HANDLE_BASE,
    );
    const second = await client.context(route, { workspace: "/repo" });
    expect(second.markdown).toBe(first.markdown);
    await client.idle();
    const ctxCalls = headers.filter((h) => h.path.endsWith("/session-context"));
    expect(ctxCalls.at(-1)!.inm).toBeTruthy();
  });

  it("should serve the cache offline, else the local restore", async () => {
    const { client, server } = await setup();
    const route = await routed(client);
    await client.addObservation(route, input("context decision"));
    const first = await client.context(route, { workspace: "/repo" });
    server.setDown(true);
    expect((await client.context(route, { workspace: "/repo" })).markdown).toBe(
      first.markdown,
    );
    const other = await client.context(route, {
      workspace: "/repo",
      semanticQuery: "different inputs",
    });
    expect(other.markdown).toContain("context decision");
  });
});

describe("flushAll", () => {
  it("should send queued writes after the server comes back", async () => {
    const { client, server } = await setup();
    const route = await routed(client);
    server.setDown(true);
    const r = await client.addObservation(route, input("later"));
    server.setDown(false);
    expect(await client.flushAll(2000)).toMatchObject({
      sent: 1,
      remaining: 0,
    });
    const [remote] = await client.get([r.id]);
    expect(remote).toMatchObject({ title: "later", author: "alice" });
  });
});
