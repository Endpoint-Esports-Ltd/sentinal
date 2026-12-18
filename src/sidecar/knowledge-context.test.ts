import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { makeTmpDir } from "../test-helpers.js";
import { MemoryStore } from "../memory/store.js";
import { MemoryService } from "../memory/service.js";
import { SpecStore } from "../spec/store.js";
import { WorktreeStore } from "../worktree/store.js";
import type { PortableProjectId } from "../project/portable-id.js";
import { PID_A } from "../knowledge/server/testing/app-fixture.js";
import { fakeServer } from "../knowledge/client/fake-server.js";
import {
  attachKnowledge,
  detachKnowledge,
  flushBeforeStop,
  flushOnSessionEnd,
  knowledgeClient,
  knowledgeFor,
  knowledgeIdle,
} from "./knowledge-context.js";
import { handleSidecarRequest } from "./routes.js";
import type { SidecarContext } from "./server.js";

let tmp = "";
const ctxs: SidecarContext[] = [];
afterEach(() => {
  for (const c of ctxs.splice(0)) {
    detachKnowledge(c);
    c.store.close();
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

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

function makeCtx(): SidecarContext {
  const store = new MemoryStore(":memory:");
  const ctx: SidecarContext = {
    store,
    service: new MemoryService(store),
    specStore: new SpecStore(store),
    wtStore: new WorktreeStore(store),
  };
  ctxs.push(ctx);
  return ctx;
}

async function remoteCtx(mode?: string) {
  tmp = realpathSync(makeTmpDir());
  const server = await fakeServer();
  const ctx = makeCtx();
  const inits: number[] = [];
  const r = attachKnowledge(ctx, {
    env: {
      SENTINAL_HOME: tmp,
      SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
      SENTINAL_KNOWLEDGE_TOKEN: "alice",
      ...(mode ? { SENTINAL_KNOWLEDGE_MODE: mode } : {}),
    },
    fetch: server.fetch,
    sleep: async () => {},
    readFile: () => null,
    homedir: () => tmp,
    portableId: (key) =>
      key === "/repo" ? pid(PID_A) : pid("pidl_" + "d".repeat(64), false),
    launchProject: null,
    vectorEnabled: true,
    startVectorInit: () => inits.push(1),
    prefetch: false,
  });
  return { ctx, server, r, inits };
}

const obs = (title: string) => ({
  sessionId: "s1",
  projectPath: "/repo",
  timestamp: Date.now(),
  type: "decision" as const,
  title,
  content: "body",
  filePaths: [],
  tags: [],
  metadata: {},
});

describe("attachKnowledge", () => {
  it("should stay disabled without a server and never route", async () => {
    const ctx = makeCtx();
    let calls = 0;
    const r = attachKnowledge(ctx, {
      env: {},
      fetch: async () => {
        calls++;
        return new Response("");
      },
      readFile: () => null,
      homedir: () => "/nowhere",
    });
    expect(r).toEqual({ enabled: false, thin: false });
    expect(await knowledgeFor(ctx, "/repo")).toBeNull();
    expect(knowledgeClient(ctx)).toBeNull();
    expect(calls).toBe(0);
  });

  it("should route a configured project", async () => {
    const { ctx, r } = await remoteCtx();
    // Thin whenever a server is configured: no model load at boot.
    expect(r).toEqual({ enabled: true, thin: true });
    expect((await knowledgeFor(ctx, "/repo"))?.projectId).toBe(PID_A);
    expect(await knowledgeFor(ctx, "/local")).toBeNull();
  });

  it("should start vector init lazily in thin mode, on the first local project only", async () => {
    const { ctx, r, inits } = await remoteCtx("remote");
    expect(r.thin).toBe(true);
    await knowledgeFor(ctx, "/repo");
    expect(inits).toEqual([]);
    await knowledgeFor(ctx, "/local");
    await knowledgeFor(ctx, "/local");
    expect(inits).toEqual([1]);
  });
});

describe("flushes", () => {
  it("should send a queued write when a session ends", async () => {
    const { ctx, server } = await remoteCtx();
    const route = (await knowledgeFor(ctx, "/repo"))!;
    server.setDown(true);
    await knowledgeClient(ctx)!.addObservation(route, obs("queued"));
    expect(knowledgeClient(ctx)!.pending()).toBe(1);
    server.setDown(false);
    const res = await handleSidecarRequest(
      new Request("http://localhost/session/s1/end", {
        method: "POST",
        body: JSON.stringify({ notification: false }),
      }),
      ctx,
    );
    expect(res.status).toBe(200);
    await knowledgeIdle(ctx);
    expect(knowledgeClient(ctx)!.pending()).toBe(0);
  });

  it("should flush before stopping", async () => {
    const { ctx, server } = await remoteCtx();
    const route = (await knowledgeFor(ctx, "/repo"))!;
    server.setDown(true);
    await knowledgeClient(ctx)!.addObservation(route, obs("queued"));
    server.setDown(false);
    const order: string[] = [];
    const client = knowledgeClient(ctx)!;
    await flushBeforeStop(ctx, () => {
      order.push(`stop:${client.pending()}`);
    });
    expect(order).toEqual(["stop:0"]);
  });

  it("should be a no-op without a client", async () => {
    const ctx = makeCtx();
    let stopped = false;
    flushOnSessionEnd(ctx);
    await flushBeforeStop(ctx, () => {
      stopped = true;
    });
    expect(stopped).toBe(true);
  });
});
