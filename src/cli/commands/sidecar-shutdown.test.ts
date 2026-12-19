import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import { SpecStore } from "../../spec/store.js";
import { WorktreeStore } from "../../worktree/store.js";
import { fakeServer } from "../../knowledge/client/fake-server.js";
import { clearHttpRegistry } from "../../knowledge/client/http.js";
import { PID_A } from "../../knowledge/server/testing/app-fixture.js";
import type { PortableProjectId } from "../../project/portable-id.js";
import {
  attachKnowledge,
  detachKnowledge,
  knowledgeClient,
  knowledgeFor,
} from "../../sidecar/knowledge-context.js";
import type { SidecarContext } from "../../sidecar/server.js";
import { createSignalShutdown } from "./sidecar-shutdown.js";

let tmp = "";
const ctxs: SidecarContext[] = [];
afterEach(() => {
  for (const c of ctxs.splice(0)) {
    detachKnowledge(c);
    try {
      c.store.close();
    } catch {
      /* already closed */
    }
  }
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
  clearHttpRegistry();
});

async function setup() {
  tmp = realpathSync(makeTmpDir());
  const server = await fakeServer();
  const store = new MemoryStore(":memory:");
  const ctx: SidecarContext = {
    store,
    service: new MemoryService(store),
    specStore: new SpecStore(store),
    wtStore: new WorktreeStore(store),
  };
  ctxs.push(ctx);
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
    portableId: () =>
      ({
        id: PID_A,
        source: "origin",
        displayName: "github.com/org/repo",
        portable: true,
        forkAmbiguous: false,
        idFile: "absent",
        warnings: [],
      }) as PortableProjectId,
    launchProject: null,
    vectorEnabled: false,
    startVectorInit: () => {},
    prefetch: false,
  });
  const route = (await knowledgeFor(ctx, "/repo"))!;
  server.setDown(true);
  await knowledgeClient(ctx)!.addObservation(route, {
    sessionId: "s1",
    projectPath: "/repo",
    timestamp: Date.now(),
    type: "decision",
    title: "queued",
    content: "body",
    filePaths: [],
    tags: [],
    metadata: {},
  });
  return { ctx, server, client: knowledgeClient(ctx)! };
}

function recorder() {
  const events: string[] = [];
  return {
    events,
    deps: {
      stop: () => events.push("stop"),
      exit: (code: number) => events.push(`exit:${code}`),
      log: () => {},
    },
  };
}

describe("createSignalShutdown", () => {
  it("should send a queued row before stopping when the server is up", async () => {
    const { ctx, server, client } = await setup();
    server.setDown(false);
    const { events, deps } = recorder();
    let pendingAtStop = -1;
    const handler = createSignalShutdown(ctx, {
      ...deps,
      stop: () => {
        pendingAtStop = client.pending();
        events.push("stop");
      },
    });
    await handler();
    expect(pendingAtStop).toBe(0);
    expect(events).toEqual(["stop", "exit:0"]);
  });

  it("should return within the bound and keep the row queued when the server is down", async () => {
    const { ctx, client } = await setup();
    const { events, deps } = recorder();
    let pendingAtStop = -1;
    const handler = createSignalShutdown(ctx, {
      ...deps,
      flushMs: 300,
      stop: () => {
        pendingAtStop = client.pending();
        events.push("stop");
      },
    });
    const t0 = Date.now();
    await handler();
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(pendingAtStop).toBe(1);
    expect(events).toEqual(["stop", "exit:0"]);
  });

  it("should exit immediately on a second signal during the flush", async () => {
    const { ctx } = await setup();
    const { events, deps } = recorder();
    const handler = createSignalShutdown(ctx, { ...deps, flushMs: 300 });
    const first = handler();
    await handler();
    expect(events).toEqual(["exit:130"]);
    await first;
    expect(events).toEqual(["exit:130", "stop", "exit:0"]);
  });
});
