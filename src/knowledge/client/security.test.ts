/**
 * Phase 6 security carry-over, through the real client: queued writes are
 * re-checked at drain time against the server url, the principal (tenant +
 * subject) and the project's route; anything that changed is dead-lettered
 * and reported, never sent.
 */
import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import { PID_A } from "../server/testing/app-fixture.js";
import { DeadLetterStore } from "./dead-letter.js";
import { fakeServer } from "./fake-server.js";
import { clearHttpRegistry } from "./http.js";
import { createKnowledgeClient, type Notice } from "./index.js";
import { loginStorePath } from "./token.js";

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

const input = (title: string) => ({
  sessionId: "s1",
  projectPath: "/repo",
  timestamp: Date.now(),
  type: "decision" as const,
  title,
  content: "body text",
  filePaths: [],
  tags: [],
  metadata: {},
});

async function world() {
  tmp = realpathSync(makeTmpDir());
  const server = await fakeServer();
  const store = new MemoryStore(":memory:");
  stores.push(store);
  const files: Record<string, string> = {};
  const env: Record<string, string> = { SENTINAL_HOME: tmp };
  const notes: Notice[] = [];
  const client = (over: { env?: Record<string, string> } = {}) =>
    createKnowledgeClient({
      store,
      service: new MemoryService(store),
      env: { ...env, ...over.env },
      fetch: server.fetch,
      sleep: async () => {},
      portableId: () => pid(PID_A),
      readFile: (p) => files[p] ?? null,
      homedir: () => tmp,
      notify: (n) => notes.push(n),
      launchProject: "/repo",
    });
  const dead = () => new DeadLetterStore(store.getRawDb(), {} as never).list();
  const posts = () =>
    server.calls.filter((c) => c === `POST /v1/projects/${PID_A}/observations`)
      .length;
  return { server, store, files, env, notes, client, dead, posts };
}

/** Queue one create while the server is down, then bring it back. */
async function queueOne(
  w: Awaited<ReturnType<typeof world>>,
  c: ReturnType<typeof createKnowledgeClient>,
) {
  const r = await c.routeFor("/repo", "/repo");
  expect(r).not.toBeNull();
  w.server.setDown(true);
  await c.addObservation(r!, input("queued"));
  w.server.setDown(false);
  expect(c.pending()).toBe(1);
}

describe("drain-time re-check", () => {
  it("should send a queued row when nothing changed", async () => {
    const w = await world();
    const c = w.client({
      env: {
        SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
        SENTINAL_KNOWLEDGE_TOKEN: "alice",
      },
    });
    await queueOne(w, c);
    const before = w.posts();
    expect(await c.flushAll(2000)).toMatchObject({
      sent: 1,
      deadLettered: 0,
    });
    // ≥: Phase 5's reconnect drain may replay the same uid (idempotent).
    expect(w.posts()).toBeGreaterThan(before);
  });

  it("should dead-letter a queued row when the server url changed", async () => {
    const w = await world();
    const a = w.client({
      env: {
        SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
        SENTINAL_KNOWLEDGE_TOKEN: "alice",
      },
    });
    await queueOne(w, a);
    const before = w.posts();
    const b = w.client({
      env: {
        SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:10",
        SENTINAL_KNOWLEDGE_TOKEN: "alice",
      },
    });
    expect(await b.flushAll(2000)).toMatchObject({
      sent: 0,
      deadLettered: 1,
      remaining: 0,
    });
    expect(w.posts()).toBe(before);
    expect(w.dead()[0]).toMatchObject({
      reason: "url-changed",
      kind: "create",
    });
    const note = w.notes.find((n) => n.source === "knowledge-dead-letter")!;
    expect(note.projectPath).toBe("/repo");
    expect(note.message).not.toContain("body text"); // ids and counts, no content
    // Never re-swept into the outbox.
    expect((await b.flushAll(500)).deadLettered).toBe(0);
    expect(b.pending()).toBe(0);
  });

  it("should dead-letter a queued create after a static token rotation", async () => {
    const w = await world();
    const env = {
      SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
      SENTINAL_KNOWLEDGE_TOKEN: "alice",
    };
    const c = w.client({ env });
    await queueOne(w, c);
    const before = w.posts();
    const rotated = w.client({
      env: { ...env, SENTINAL_KNOWLEDGE_TOKEN: "bob" },
    });
    expect((await rotated.flushAll(2000)).deadLettered).toBe(1);
    expect(w.posts()).toBe(before);
    expect(w.dead()[0]!.reason).toBe("principal-changed");
  });

  it("should drain after a login refresh but dead-letter a different subject or tenant", async () => {
    const w = await world();
    const cfg = join(tmp, "knowledge.json");
    w.files[cfg] = JSON.stringify({
      servers: [{ name: "team", url: "http://127.0.0.1:9", login: true }],
    });
    const store = loginStorePath(tmp, "team");
    const login = (accessToken: string, identity: string) => {
      w.files[store] = JSON.stringify({ accessToken, identity });
    };
    login("alice", "https://idp|u1|t1");
    const c = w.client();
    await queueOne(w, c);
    // Refresh: new access token (same principal on the fake), same identity.
    login("alice", "https://idp|u1|t1");
    expect((await w.client().flushAll(2000)).sent).toBe(1);

    await queueOne(w, c);
    login("alice", "https://idp|u2|t1");
    expect((await w.client().flushAll(2000)).deadLettered).toBe(1);

    login("alice", "https://idp|u1|t1");
    await queueOne(w, w.client());
    login("alice", "https://idp|u1|t2");
    expect((await w.client().flushAll(2000)).deadLettered).toBe(1);
    expect(w.dead().map((d) => d.reason)).toEqual([
      "principal-changed",
      "principal-changed",
    ]);
  });

  it("should dead-letter a row whose project now routes to another server", async () => {
    const w = await world();
    const cfg = join(tmp, "knowledge.json");
    w.files[cfg] = JSON.stringify({
      servers: [
        { name: "a", url: "http://127.0.0.1:9", token: "alice" },
        { name: "b", url: "http://127.0.0.1:10", token: "alice" },
      ],
    });
    const assoc = join(tmp, "knowledge-associations.json");
    const { writeFileSync } = await import("node:fs");
    writeFileSync(
      assoc,
      JSON.stringify({
        [PID_A]: { server: "a", namespace: "default", at: Date.now() },
      }),
    );
    const c = w.client();
    await queueOne(w, c);
    writeFileSync(
      assoc,
      JSON.stringify({
        [PID_A]: { server: "b", namespace: "default", at: Date.now() },
      }),
    );
    expect((await w.client().flushAll(2000)).deadLettered).toBe(1);
    expect(w.dead()[0]!.reason).toBe("project-rerouted");
  });

  it("should keep a row waiting while its project cannot be resolved", async () => {
    const w = await world();
    const cfg = join(tmp, "knowledge.json");
    w.files[cfg] = JSON.stringify({
      servers: [
        { name: "a", url: "http://127.0.0.1:9", token: "alice" },
        { name: "b", url: "http://127.0.0.1:10", token: "alice" },
      ],
    });
    const assoc = join(tmp, "knowledge-associations.json");
    const { writeFileSync, rmSync: rm } = await import("node:fs");
    writeFileSync(
      assoc,
      JSON.stringify({
        [PID_A]: { server: "a", namespace: "default", at: Date.now() },
      }),
    );
    const c = w.client();
    await queueOne(w, c);
    rm(assoc);
    // Association gone, both servers unreachable → unresolved: wait, unsent.
    w.server.setDown(true);
    const r = await w.client().flushAll(300);
    expect(r).toMatchObject({ sent: 0, deadLettered: 0, remaining: 1 });
  });
});
