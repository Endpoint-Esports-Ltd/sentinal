/**
 * `POST /session` mirrors the project's server notifications before it
 * answers (Phase 6, Task 5), strictly bounded and failing open, so Claude
 * Code's SessionStart digest — which reads the store right after creating
 * the session — shows them.
 */
import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import { MemoryStore } from "../memory/store.js";
import { MemoryService } from "../memory/service.js";
import { SpecStore } from "../spec/store.js";
import { WorktreeStore } from "../worktree/store.js";
import type { PortableProjectId } from "../project/portable-id.js";
import { newUuidV7 } from "../knowledge/protocol/index.js";
import { PID_A, obs } from "../knowledge/server/testing/app-fixture.js";
import { fakeServer } from "../knowledge/client/fake-server.js";
import { surfaceSessionNotifications } from "../hooks/session-notifications.js";
import { attachKnowledge, detachKnowledge } from "./knowledge-context.js";
import { handleSidecarRequest } from "./routes.js";
import type { SidecarContext } from "./server.js";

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

let tmp = "";
let repo = "";
let ctx: SidecarContext;
let server: Awaited<ReturnType<typeof fakeServer>>;
let delayMs = 0;
let fetches = 0;

function context(withServer: boolean): SidecarContext {
  const store = new MemoryStore(":memory:");
  const c: SidecarContext = {
    store,
    service: new MemoryService(store),
    specStore: new SpecStore(store),
    wtStore: new WorktreeStore(store),
  };
  attachKnowledge(c, {
    env: withServer
      ? {
          SENTINAL_HOME: tmp,
          SENTINAL_KNOWLEDGE_URL: "http://127.0.0.1:9",
          SENTINAL_KNOWLEDGE_TOKEN: "alice",
        }
      : { SENTINAL_HOME: tmp },
    fetch: async (input, init) => {
      fetches++;
      const path = new URL(input instanceof Request ? input.url : String(input))
        .pathname;
      if (delayMs && path.endsWith("/notifications")) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      return server.fetch(input, init);
    },
    sleep: async () => {},
    readFile: () => null,
    homedir: () => tmp,
    portableId: () => pid(PID_A),
    launchProject: null,
    prefetch: false,
  });
  return c;
}

async function createSession(c: SidecarContext, id: string) {
  return handleSidecarRequest(
    new Request("http://localhost/session", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ id, projectPath: repo, assistant: "claude" }),
    }),
    c,
  );
}

beforeEach(async () => {
  tmp = realpathSync(makeTmpDir());
  repo = join(tmp, "repo");
  mkdirSync(repo);
  delayMs = 0;
  fetches = 0;
  server = await fakeServer();
  await server.call("POST", `/v1/projects/${PID_A}/observations`, {
    as: "alice",
    body: obs(),
  });
  await server.call("POST", `/v1/projects/${PID_A}/notifications`, {
    as: "bob",
    body: { uid: newUuidV7(), type: "warning", title: "server says hi" },
  });
});

afterEach(() => {
  detachKnowledge(ctx);
  ctx.store.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("POST /session with a knowledge server", () => {
  it("should mirror server notifications so the digest shows them once", async () => {
    ctx = context(true);
    expect((await createSession(ctx, "s1")).status).toBe(200);
    const shown: string[] = [];
    const reader = {
      listCandidates: (p: string, n: number) =>
        ctx.store.getNotifications({ unread: true, projectPath: p, limit: n }),
      markRead: (id: number) => ctx.store.markNotificationRead(id),
    };
    const first = await surfaceSessionNotifications(reader, repo);
    shown.push(...(first ?? "").split("\n"));
    expect(first).toContain("server says hi");
    await createSession(ctx, "s2");
    const second = await surfaceSessionNotifications(reader, repo);
    expect(second ?? "").not.toContain("server says hi");
  });

  it("should answer within the bound when the server is slow", async () => {
    ctx = context(true);
    delayMs = 4000;
    const t0 = Date.now();
    expect((await createSession(ctx, "s1")).status).toBe(200);
    expect(Date.now() - t0).toBeLessThan(2500);
  }, 10_000);

  it("should make no network call without a configured server", async () => {
    ctx = context(false);
    expect((await createSession(ctx, "s1")).status).toBe(200);
    expect(fetches).toBe(0);
  });
});
