/**
 * D11 team features through the knowledge client (Phase 6, Task 6).
 */
import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import { addSharedObservation } from "../../memory/shared.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import { PID_A } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import { clearHttpRegistry } from "./http.js";
import { createKnowledgeClient } from "./index.js";
import { localVisibility, storeVisibility } from "./backend-team.js";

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
  const repo = join(tmp, "repo");
  mkdirSync(repo);
  const server = await fakeServer();
  const make = (token: string) => {
    const store = new MemoryStore(":memory:");
    stores.push(store);
    return createKnowledgeClient({
      store,
      service: new MemoryService(store),
      env: {
        SENTINAL_HOME: join(tmp, token),
        SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
        SENTINAL_KNOWLEDGE_TOKEN: token,
      },
      fetch: server.fetch,
      sleep: async () => {},
      portableId: () => pid(PID_A),
      readFile: () => null,
      homedir: () => tmp,
      notify: () => {},
      launchProject: repo,
    });
  };
  const alice = make("alice");
  const bob = make("bob");
  const ra = (await alice.routeFor(repo, repo))!;
  const rb = (await bob.routeFor(repo, repo))!;
  return { server, repo, alice, bob, ra, rb };
}

const input = (title: string, type = "decision" as const) => ({
  sessionId: "s1",
  projectPath: "/repo",
  timestamp: Date.now(),
  type,
  title,
  content: `${title} body`,
  filePaths: [],
  tags: [],
  metadata: {},
});

async function remoteRow(
  server: Awaited<ReturnType<typeof fakeServer>>,
  id: number,
) {
  const res = await server.call(
    "GET",
    `/v1/projects/${PID_A}/observations?ids=${id}`,
    { as: "alice" },
  );
  return ((await res.json()) as { observations: any[] }).observations[0];
}

describe("team features", () => {
  it("should honour an explicit visibility and the shared flag on writes", async () => {
    const { server, alice, ra } = await setup();
    const p = await alice.addObservation(ra, input("private one"), {
      visibility: "private",
    });
    expect((await remoteRow(server, p.remoteId!)).visibility).toBe("private");
    const s = await alice.addObservation(ra, input("shared one"), {
      shared: true,
    });
    expect((await remoteRow(server, s.remoteId!)).shared).toBe(true);
    const e = await alice.addObservation(
      ra,
      input("an error", "error" as never),
      {
        shared: true,
      },
    );
    expect((await remoteRow(server, e.remoteId!)).shared).toBe(false);
  });

  it("should filter search and timeline by author", async () => {
    const { alice, bob, ra, rb } = await setup();
    const a = await alice.addObservation(ra, input("sqlite alice"));
    await bob.addObservation(rb, input("sqlite bob"));
    const mine = await alice.search(ra, "sqlite", { author: "alice" });
    expect(mine.map((x) => x.title)).toEqual(["sqlite alice"]);
    expect(mine[0]!.author).toBe("alice");
    const all = await alice.search(ra, "sqlite");
    const bobs = all.find((x) => x.title === "sqlite bob")!;
    // The server's author filter applies to the anchor too.
    const t = await alice.timeline(bobs.id, 5, { author: "bob" });
    expect(t!.entries.map((x) => x.title)).toEqual(["sqlite bob"]);
    expect(await alice.timeline(a.id, 5, { author: "bob" })).toMatchObject({
      entries: [],
    });
  });

  it("should promote a private row for its author and then share it", async () => {
    const { server, alice, bob, ra, rb } = await setup();
    const p = await alice.addObservation(ra, input("secret"), {
      visibility: "private",
    });
    const theirs = await bob.addObservation(rb, input("bob private"), {
      visibility: "private",
    });
    expect(await alice.share(p.id)).toMatchObject({
      status: "promoted+shared",
    });
    const row = await remoteRow(server, p.remoteId!);
    expect(row).toMatchObject({ visibility: "team", shared: true });
    // A handle alice does not own (bob's row) is not reachable for her.
    expect((await bob.share(theirs.id)).status).toBe("promoted+shared");
    expect(await alice.share(123)).toEqual({ status: "local" });
  });

  it("should refuse another principal's share of a private row", async () => {
    const { server, alice, bob, ra, rb } = await setup();
    const w = await alice.addObservation(ra, input("cache decision"));
    const hit = (await bob.search(rb, "cache")).find(
      (x) => x.title === "cache decision",
    )!;
    await alice.update(w.id, { visibility: "private" });
    const r = await bob.share(hit.id);
    expect(r.status).toBe("refused");
    expect(r.message).toContain("author");
    expect(await remoteRow(server, w.remoteId!)).toMatchObject({
      visibility: "private",
      shared: false,
    });
  });

  it("should let a non-author curate a team row without promoting", async () => {
    const { server, alice, bob, ra, rb } = await setup();
    const w = await alice.addObservation(ra, input("team decision"));
    const hit = (await bob.search(rb, "team")).find(
      (x) => x.title === "team decision",
    )!;
    expect((await bob.share(hit.id)).status).toBe("shared");
    expect((await remoteRow(server, w.remoteId!)).shared).toBe(true);
  });

  it("should promote without sharing in promote-only mode", async () => {
    const { server, alice, ra } = await setup();
    const p = await alice.addObservation(ra, input("promote me"), {
      visibility: "private",
    });
    expect(await alice.share(p.id, { promoteOnly: true })).toEqual({
      status: "promoted",
    });
    expect(await remoteRow(server, p.remoteId!)).toMatchObject({
      visibility: "team",
      shared: false,
    });
    expect((await alice.share(p.id, { promoteOnly: true })).status).toBe(
      "unchanged",
    );
    server.setDown(true);
    const q = await alice.addObservation(ra, input("queued private"), {
      visibility: "private",
    });
    expect((await alice.share(q.id, { promoteOnly: true })).status).toBe(
      "queued",
    );
    server.setDown(false);
    await alice.flushAll(2000);
    const [got] = await alice.get([q.id]);
    expect(await remoteRow(server, got!.remoteId!)).toMatchObject({
      visibility: "team",
      shared: false,
    });
  });

  it("should refuse to share a type the file channel would refuse", async () => {
    const { alice, ra } = await setup();
    const e = await alice.addObservation(ra, input("boom", "error" as never));
    expect((await alice.share(e.id)).status).toBe("refused");
  });

  it("should share a still-queued create when it is sent", async () => {
    const { server, alice, ra } = await setup();
    server.setDown(true);
    const q = await alice.addObservation(ra, input("queued decision"), {
      visibility: "private",
    });
    expect(await alice.share(q.id)).toMatchObject({ status: "queued" });
    server.setDown(false);
    await alice.flushAll(2000);
    const [got] = await alice.get([q.id]);
    const row = await remoteRow(server, got!.remoteId!);
    expect(row).toMatchObject({ visibility: "team", shared: true });
  });

  it("should record remote use of search hits in the background", async () => {
    const { server, alice, ra } = await setup();
    const w = await alice.addObservation(ra, input("usage row"));
    server.calls.length = 0;
    await alice.search(ra, "usage", { recordUse: true });
    await alice.idle();
    expect(server.calls).toContain(`POST /v1/projects/${PID_A}/usage`);
    expect(server.calls).not.toContain(
      `GET /v1/projects/${PID_A}/observations`,
    );
    expect((await remoteRow(server, w.remoteId!)).useCount).toBe(1);
  });

  it("should add file-channel shared memory to a remote context once", async () => {
    const { repo, alice, ra } = await setup();
    await alice.addObservation(ra, input("on the server"));
    addSharedObservation(repo, {
      type: "decision",
      title: "file channel only",
      content: "c",
      tags: [],
      filePaths: [],
    } as never);
    addSharedObservation(repo, {
      type: "decision",
      title: "on the server",
      content: "c",
      tags: [],
      filePaths: [],
    } as never);
    const c = await alice.context(ra, { workspace: repo });
    expect(c.markdown).toContain("file channel only");
    expect(c.markdown.split("on the server").length - 1).toBe(1);
  });
});

describe("local visibility", () => {
  it("should persist an explicit visibility on a local row", () => {
    const store = new MemoryStore(":memory:");
    stores.push(store);
    const o = store.insertObservation({ ...input("x"), projectPath: "/p" });
    expect(localVisibility(store.getRawDb(), o.id)).toBeNull();
    storeVisibility(store.getRawDb(), o.id, "private");
    expect(localVisibility(store.getRawDb(), o.id)).toBe("private");
  });
});
