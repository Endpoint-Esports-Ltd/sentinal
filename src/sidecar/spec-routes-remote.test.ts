/**
 * Spec routes with a knowledge server (Phase 6, Task 4): `POST /spec/sync`
 * pushes the plan of a routed project, and `/spec/metrics` falls back to the
 * server when the local DB has no such spec.
 */
import { describe, it, expect, afterEach, beforeEach } from "bun:test";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../test-helpers.js";
import { MemoryStore } from "../memory/store.js";
import { MemoryService } from "../memory/service.js";
import { SpecStore } from "../spec/store.js";
import { WorktreeStore } from "../worktree/store.js";
import type { PortableProjectId } from "../project/portable-id.js";
import { PID_A, obs } from "../knowledge/server/testing/app-fixture.js";
import { fakeServer } from "../knowledge/client/fake-server.js";
import {
  attachKnowledge,
  detachKnowledge,
  knowledgeIdle,
} from "./knowledge-context.js";
import { handleSidecarRequest } from "./routes.js";
import { handleSpecMetricsRequest } from "./spec-routes.js";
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

const SLUG = "2026-01-01-remote-plan";
const PLAN = `# Remote Plan

Status: IN_PROGRESS
Type: Feature

## Progress Tracking

- [ ] Task 1: One
`;

let tmp = "";
let repo = "";
let server: Awaited<ReturnType<typeof fakeServer>>;
const ctxs: SidecarContext[] = [];

function newCtx(): SidecarContext {
  const store = new MemoryStore(":memory:");
  const ctx: SidecarContext = {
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
  ctxs.push(ctx);
  return ctx;
}

async function metrics(ctx: SidecarContext, project: string) {
  const res = await handleSpecMetricsRequest(
    new Request(
      `http://localhost/spec/metrics?spec_id=${SLUG}&project=${encodeURIComponent(project)}`,
    ),
    ctx,
  );
  return ((await res!.json()) as { data: any }).data;
}

beforeEach(async () => {
  tmp = realpathSync(makeTmpDir());
  repo = join(tmp, "repo");
  mkdirSync(join(repo, "docs", "plans"), { recursive: true });
  writeFileSync(join(repo, "docs", "plans", `${SLUG}.md`), PLAN);
  server = await fakeServer();
  // Assigned on the server: spec writes never assign a project.
  await server.call("POST", `/v1/projects/${PID_A}/observations`, {
    as: "alice",
    body: obs(),
  });
});

afterEach(() => {
  for (const c of ctxs.splice(0)) {
    detachKnowledge(c);
    c.store.close();
  }
  rmSync(tmp, { recursive: true, force: true });
});

describe("spec routes with a knowledge server", () => {
  it("should push a plan synced through the sidecar and serve it to another home", async () => {
    const a = newCtx();
    const res = await handleSidecarRequest(
      new Request("http://localhost/spec/sync", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          planPath: join(repo, "docs", "plans", `${SLUG}.md`),
          projectPath: repo,
        }),
      }),
      a,
    );
    expect(res.status).toBe(200);
    await new Promise((r) => setTimeout(r, 700));
    await knowledgeIdle(a);
    expect(
      server.calls.some((c) => c === `PUT /v1/projects/${PID_A}/specs/${SLUG}`),
    ).toBe(true);

    const b = newCtx();
    const m = await metrics(b, repo);
    expect(m.spec?.title).toBe("Remote Plan");
    expect(m.tasks).toHaveLength(1);
  });

  it("should not ask the server when the local DB has the spec", async () => {
    const a = newCtx();
    a.specStore.syncFromPlanFile(
      join(repo, "docs", "plans", `${SLUG}.md`),
      repo,
    );
    server.calls.length = 0;
    const m = await metrics(a, repo);
    expect(m.spec?.title).toBe("Remote Plan");
    expect(server.calls.filter((c) => c.includes("/metrics"))).toEqual([]);
  });

  it("should answer spec: null without a project parameter", async () => {
    const a = newCtx();
    const res = await handleSpecMetricsRequest(
      new Request(`http://localhost/spec/metrics?spec_id=${SLUG}`),
      a,
    );
    expect(((await res!.json()) as { data: any }).data.spec).toBeNull();
  });
});
