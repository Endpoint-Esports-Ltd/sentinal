/**
 * Local mode is unchanged (Phase 5, Task 10): with no knowledge server
 * configured, attaching the knowledge client makes zero network calls and
 * every memory route answers exactly what a sidecar without it answers.
 * Phase 6 adds `/memory/share`, `/spec/metrics` and the `POST /session`
 * notification mirror to the script.
 */
import { describe, it, expect, afterEach, spyOn } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { MemoryService } from "../../memory/service.js";
import { SpecStore } from "../../spec/store.js";
import { WorktreeStore } from "../../worktree/store.js";
import {
  attachKnowledge,
  detachKnowledge,
} from "../../sidecar/knowledge-context.js";
import { handleSidecarRequest } from "../../sidecar/routes.js";
import { handleSpecMetricsRequest } from "../../sidecar/spec-routes.js";
import type { SidecarContext } from "../../sidecar/server.js";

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

function makeCtx(project: string): SidecarContext {
  const store = new MemoryStore(":memory:");
  const service = new MemoryService(store);
  const ctx: SidecarContext = {
    store,
    service,
    specStore: new SpecStore(store),
    wtStore: new WorktreeStore(store),
  };
  ctxs.push(ctx);
  const base = Date.now() - 60_000;
  ["sqlite loader decision", "cache invalidation fix", "routing note"].forEach(
    (title, i) =>
      service.addObservation({
        sessionId: "s",
        projectPath: project,
        timestamp: base + i,
        type: i === 1 ? "fix" : "decision",
        title,
        content: `${title} content`,
        filePaths: [],
        tags: [],
        metadata: {},
      }),
  );
  return ctx;
}

async function call(ctx: SidecarContext, path: string, body?: unknown) {
  const req = () =>
    new Request(`http://localhost${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  // `/spec/metrics` is a standalone handler (server.ts), not in the dispatcher.
  const res =
    (await handleSpecMetricsRequest(req(), ctx)) ??
    (await handleSidecarRequest(req(), ctx));
  return { status: res.status, json: (await res.json()) as unknown };
}

/** Drop wall-clock fields that differ between two runs. */
function stable(v: unknown): unknown {
  return JSON.parse(
    JSON.stringify(v, (k, x) =>
      [
        "timestamp",
        "lastUsedAt",
        "validFrom",
        "oldestTimestamp",
        "newestTimestamp",
      ].includes(k)
        ? undefined
        : x,
    ),
  );
}

describe("local mode (no knowledge server)", () => {
  it("should make no network calls and answer every route exactly as before", async () => {
    tmp = realpathSync(makeTmpDir());
    const project = tmp;
    const globalFetch = spyOn(globalThis, "fetch");
    let injected = 0;
    const plain = makeCtx(project);
    const withClient = makeCtx(project);
    const r = attachKnowledge(withClient, {
      env: { SENTINAL_HOME: tmp },
      homedir: () => tmp,
      fetch: async () => {
        injected++;
        return new Response("");
      },
    });
    expect(r).toEqual({ enabled: false, thin: false });

    const q = encodeURIComponent(project);
    const script: Array<[string, unknown?]> = [
      [
        "/observation",
        {
          sessionId: "s",
          projectPath: project,
          type: "decision",
          title: "new decision",
          content: "new content",
        },
      ],
      [`/context?project=${q}`],
      ["/memory/search", { query: "sqlite", project }],
      ["/memory/search", { query: "fix", project, recordUse: true }],
      ["/memory/timeline", { anchor: 2, depth: 2, project }],
      ["/memory/get", { ids: [1, 2, 99] }],
      ["/memory/update", { id: 3, title: "routing note v2" }],
      ["/memory/delete", { id: 1 }],
      ["/memory/stats"],
      // Phase 6 routes.
      ["/memory/share", { id: 2, shared: true }],
      [`/spec/metrics?spec_id=some-plan&project=${q}`],
      ["/session", { id: "s-local", projectPath: project }],
    ];
    for (const [path, body] of script) {
      const a = await call(plain, path, body);
      const b = await call(withClient, path, body);
      expect({ path, ...(stable(b) as object) }).toEqual({
        path,
        ...(stable(a) as object),
      });
    }
    plain.service.flushUsage();
    withClient.service.flushUsage();
    const usage = (c: SidecarContext) =>
      c.store
        .getRawDb()
        .prepare("SELECT id, use_count FROM observations ORDER BY id")
        .all();
    expect(usage(withClient)).toEqual(usage(plain));
    expect(injected).toBe(0);
    expect(globalFetch).not.toHaveBeenCalled();
    globalFetch.mockRestore();
  });
});
