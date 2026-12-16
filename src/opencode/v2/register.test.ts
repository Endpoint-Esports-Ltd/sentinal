import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import events from "../__fixtures__/v2/events.json";
import sessionHooks from "../__fixtures__/v2/session-hooks.json";
import toolHooks from "../__fixtures__/v2/tool-hooks.json";
import { SidecarClient } from "../../sidecar/client.js";
import { findActivePlan } from "../../spec/detect.js";
import { createSentinalEngine, type SentinalEngine } from "../engine/engine.js";
import { createV2Host } from "./host.js";
import { registerSentinal } from "./register.js";
import { NUDGE_BUDGET, nudgeText } from "./stop-guard.js";
import type { V2Ctx } from "./types.js";

// ─── Fakes ───────────────────────────────────────────────────────────────────

type Fn = (...a: any[]) => any;

/** A sidecar whose unknown methods resolve to null; every call is recorded. */
function fakeSidecar(over: Record<string, Fn> = {}) {
  const calls: Record<string, unknown[][]> = {};
  const defaults: Record<string, Fn> = {
    getActiveSessions: async () => [],
    listSessionNotifications: async () => [],
    memorySearch: async () => [],
    listActiveTddStates: async () => [],
    tddTransition: async () => ({ count: 0 }),
    getTddState: async () => ({ state: "IDLE", hasActiveSpec: false }),
  };
  const target: Record<string, Fn> = { ...defaults, ...over };
  const client = new Proxy(target, {
    get(t, k: string) {
      if (k === "then") return undefined;
      const fn = t[k] ?? (async () => null);
      return (...a: unknown[]) => {
        (calls[k] ??= []).push(a);
        return fn(...a);
      };
    },
  });
  return { client: client as unknown as SidecarClient, calls };
}

/** A pushable server-wide event stream that ends on abort. */
function eventStream() {
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  const subscriptions: Array<{ types?: string[] }> = [];
  let ended = false;
  return {
    subscriptions,
    get ended() {
      return ended;
    },
    push(e: unknown) {
      queue.push(e);
      wake?.();
    },
    subscribe(opts: { types?: string[]; signal?: AbortSignal } = {}) {
      subscriptions.push(opts);
      return {
        async *[Symbol.asyncIterator]() {
          const onAbort = () => wake?.();
          opts.signal?.addEventListener("abort", onAbort);
          try {
            while (!opts.signal?.aborted) {
              if (queue.length === 0)
                await new Promise<void>((r) => (wake = r));
              wake = null;
              while (queue.length > 0 && !opts.signal?.aborted)
                yield queue.shift();
            }
          } finally {
            ended = true;
          }
        },
      };
    },
  };
}

interface FakeCtxOpts {
  sessionHookThrows?: boolean;
  sessions?: Record<string, { parentID?: string }>;
  mcpServers?: Record<string, Record<string, unknown>>;
  /** Expose a recording `session.instructions.entry` API. */
  entries?: { failPut?: boolean; hangRemove?: boolean };
}

type EntryCall = {
  op: string;
  sessionID?: string;
  key?: string;
  value?: unknown;
};

function fakeCtx(dir: string, o: FakeCtxOpts = {}) {
  const hooks = new Map<string, Fn>();
  const synthetic: Array<{ sessionID: string; text: string }> = [];
  const gets: string[] = [];
  const tools: Array<Record<string, any>> = [];
  const stream = eventStream();
  const mcp = o.mcpServers ?? {};
  const reg = { dispose: async () => {} };
  const entryCalls: EntryCall[] = [];
  const instructions = o.entries
    ? {
        entry: {
          put: async (i: {
            sessionID: string;
            key: string;
            value: unknown;
          }) => {
            entryCalls.push({ op: "put", ...i });
            if (o.entries?.failPut) throw new Error("SchemaError");
          },
          remove: async (i: { sessionID: string; key: string }) => {
            entryCalls.push({ op: "remove", ...i });
            if (o.entries?.hangRemove) await new Promise(() => {});
          },
          list: async (i: { sessionID: string }) => {
            entryCalls.push({ op: "list", ...i });
            return [];
          },
        },
      }
    : undefined;
  const ctx = {
    location: { directory: dir },
    tool: {
      hook: async (name: string, cb: Fn) => {
        hooks.set(`tool:${name}`, cb);
        return reg;
      },
      transform: async (cb: Fn) => {
        cb({ add: (t: Record<string, unknown>) => tools.push(t) });
        return reg;
      },
    },
    session: {
      hook: async (name: string, cb: Fn) => {
        if (o.sessionHookThrows) throw new Error("session.hook exploded");
        hooks.set(`session:${name}`, cb);
        return reg;
      },
      synthetic: async (i: { sessionID: string; text: string }) => {
        synthetic.push(i);
        return sessionHooks.syntheticResult.r;
      },
      get: async ({ sessionID }: { sessionID: string }) => {
        gets.push(sessionID);
        return { id: sessionID, ...(o.sessions?.[sessionID] ?? {}) };
      },
      list: async () => ({ data: [], cursor: {} }),
      context: async () => [],
      ...(instructions ? { instructions } : {}),
    },
    event: { subscribe: stream.subscribe },
    mcp: {
      transform: async (cb: Fn) => {
        cb({
          get: (n: string) => mcp[n],
          update: (n: string, f: Fn) => {
            if (mcp[n]) f(mcp[n]);
          },
        });
        return reg;
      },
    },
  };
  const fire = (key: string, e: unknown) => {
    const cb = hooks.get(key);
    if (!cb) throw new Error(`no hook ${key}`);
    return cb(e);
  };
  return {
    ctx: ctx as unknown as V2Ctx,
    hooks,
    fire,
    synthetic,
    gets,
    tools,
    stream,
    mcp,
    entryCalls,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 30));
const clone = <T>(v: T): T => JSON.parse(JSON.stringify(v)) as T;

// ─── Setup ───────────────────────────────────────────────────────────────────

let tmp: string;
let other: string;
let home: string;
let prevHome: string | undefined;
let cleanups: Array<() => unknown>;

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "v2-register-")));
  other = realpathSync(mkdtempSync(join(tmpdir(), "v2-register-other-")));
  home = realpathSync(mkdtempSync(join(tmpdir(), "v2-register-home-")));
  mkdirSync(join(tmp, "src"), { recursive: true });
  prevHome = process.env.SENTINAL_HOME;
  process.env.SENTINAL_HOME = home;
  cleanups = [];
});

afterEach(async () => {
  for (const c of cleanups) await c();
  if (prevHome === undefined) delete process.env.SENTINAL_HOME;
  else process.env.SENTINAL_HOME = prevHome;
  for (const d of [tmp, other, home])
    rmSync(d, { recursive: true, force: true });
});

async function boot(sidecar = fakeSidecar(), o: FakeCtxOpts = {}) {
  const f = fakeCtx(tmp, o);
  const spy = spyOn(SidecarClient, "connectWithRetry").mockResolvedValue(
    sidecar.client,
  );
  let engine: SentinalEngine;
  try {
    engine = createSentinalEngine({
      directory: tmp,
      worktree: tmp,
      host: createV2Host(f.ctx),
      sessionMode: "v2-real",
      autoStart: false,
    });
    await engine.init();
    expect(spy).toHaveBeenCalled();
  } finally {
    spy.mockRestore();
  }
  const cleanup = await registerSentinal(f.ctx, engine);
  cleanups.push(cleanup);
  return { ...f, engine, cleanup, sidecar };
}

function writePlan(): string {
  const plans = join(tmp, "docs", "plans");
  mkdirSync(plans, { recursive: true });
  writeFileSync(
    join(plans, "2026-01-01-x.md"),
    `# X\nStatus: IN_PROGRESS\nType: Feature\n\n## Progress Tracking\n\n- [x] Task 1: One\n- [ ] Task 2: Two\n`,
  );
  return findActivePlan(tmp)?.spec.id ?? "";
}

// ─── Tool hooks ──────────────────────────────────────────────────────────────

describe("execute.before", () => {
  it("blocks a guarded impl file (V2 `path`) by throwing the TDD guard", async () => {
    writePlan();
    const sc = fakeSidecar({
      getTddState: async () => ({ state: "IDLE", hasActiveSpec: true }),
    });
    const b = await boot(sc);
    const seen: Array<Record<string, unknown>> = [];
    const orig = b.engine.beforeTool;
    b.engine.beforeTool = (call) => {
      seen.push(call as unknown as Record<string, unknown>);
      return orig(call);
    };
    const e = clone(toolHooks.beforeEdit);
    e.input.path = join(tmp, "src", "foo.ts");
    await expect(b.fire("tool:execute.before", e)).rejects.toThrow(
      "[Sentinal TDD Guard]",
    );
    expect(seen[0]).toMatchObject({
      tool: "edit",
      sessionID: e.sessionID,
      callID: e.id,
      args: { filePath: join(tmp, "src", "foo.ts") },
    });
    expect(sc.calls.getTddState?.[0]?.[0]).toBe(join(tmp, "src", "foo.ts"));
  });

  it("normalizes shell → bash and allows a non-guarded call", async () => {
    const b = await boot();
    const seen: string[] = [];
    const orig = b.engine.beforeTool;
    b.engine.beforeTool = (call) => {
      seen.push(call.tool);
      return orig(call);
    };
    await b.fire("tool:execute.before", clone(toolHooks.beforeShell));
    expect(seen).toEqual(["bash"]);
  });

  it("never throws when the engine itself fails", async () => {
    const b = await boot();
    b.engine.beforeTool = async () => {
      throw new Error("engine bug");
    };
    await b.fire("tool:execute.before", clone(toolHooks.beforeRead));
  });
});

describe("execute.after", () => {
  it("passes the shell exit code and output, normalized", async () => {
    const b = await boot();
    const seen: Array<Record<string, unknown>> = [];
    b.engine.afterTool = async (r) => {
      seen.push(r as unknown as Record<string, unknown>);
      return { pending: Promise.resolve() };
    };
    const e = clone(toolHooks.afterShellExit3);
    await b.fire("tool:execute.after", e);
    expect(seen[0]).toMatchObject({
      tool: "bash",
      sessionID: e.sessionID,
      callID: "call_7",
      exitCode: 3,
      output: "probe-out\nprobe-err\n",
      args: { command: e.input.command },
    });
  });

  it("appends a block to the result content and never throws (F5b)", async () => {
    const b = await boot();
    b.engine.afterTool = async () => ({
      block: "BLOCKED: fix it",
      pending: Promise.resolve(),
    });
    const e = clone(toolHooks.afterEditCompleted);
    await b.fire("tool:execute.after", e);
    expect(e.result.content.at(-1)).toEqual({
      type: "text",
      text: "BLOCKED: fix it",
    });
    expect(e.result.content).toHaveLength(2);

    const s = clone(toolHooks.afterEditCompleted) as unknown as {
      result: { content: unknown };
    };
    s.result.content = "plain";
    await b.fire("tool:execute.after", s);
    expect(s.result.content).toEqual([
      { type: "text", text: "plain" },
      { type: "text", text: "BLOCKED: fix it" },
    ]);
  });

  it("never throws when the engine rejects", async () => {
    const b = await boot();
    b.engine.afterTool = async () => {
      throw new Error("engine bug");
    };
    await b.fire("tool:execute.after", clone(toolHooks.afterEditCompleted));
  });

  it("captures a thrown tool failure keyed by the call id", async () => {
    const b = await boot();
    const seen: unknown[] = [];
    b.engine.captureToolFailure = async (f) => {
      seen.push(f);
      return true;
    };
    const e = clone(toolHooks.afterEditMismatchError);
    await b.fire("tool:execute.after", e);
    expect(seen).toEqual([
      {
        tool: "edit",
        sessionID: e.sessionID,
        partID: "call_5",
        error: e.error.message,
        input: { ...e.input, filePath: e.input.path },
        interrupted: false,
      },
    ]);
  });

  it("never captures a permission denial — a user decision, not a failure", async () => {
    const b = await boot();
    const seen: unknown[] = [];
    b.engine.captureToolFailure = async (f) => {
      seen.push(f);
      return true;
    };
    await b.fire(
      "tool:execute.after",
      clone(toolHooks.afterEditPermissionDenied),
    );
    expect(seen).toEqual([]);
  });
});

describe("nudge wording", () => {
  it("names the reason in every nudge", () => {
    for (let n = 1; n <= NUDGE_BUDGET; n++)
      expect(nudgeText(n, "Plan X is IN_PROGRESS")).toContain(
        "Plan X is IN_PROGRESS",
      );
  });
});

// ─── Session hooks ───────────────────────────────────────────────────────────

describe("context / compaction hooks", () => {
  it("pushes system blocks as text parts", async () => {
    const b = await boot();
    b.engine.systemBlocks = async () => ["A", "B"];
    b.engine.compactionContext = async () => ["C"];
    const e = { sessionID: "ses_1", system: [{ type: "text", text: "x" }] };
    await b.fire("session:context", e);
    expect(e.system.slice(1)).toEqual([
      { type: "text", text: "A" },
      { type: "text", text: "B" },
    ]);
    const c = { sessionID: "ses_1", system: [] as unknown[] };
    await b.fire("session:compaction", c);
    expect(c.system).toEqual([{ type: "text", text: "C" }]);
  });

  it("injects queued autocontinue context once after compaction.ended", async () => {
    const b = await boot();
    b.engine.systemBlocks = async () => [];
    b.engine.autocontinue = async () => ({
      shouldContinue: true,
      context: ["RESUME"],
    });
    const created = clone(events.events["session.created"]);
    created.location.directory = tmp;
    created.data.location.directory = tmp;
    const id = created.data.sessionID;
    b.stream.push(created);
    const ended = clone(events.events["session.compaction.ended"]);
    ended.data.sessionID = id;
    b.stream.push(ended);
    await settle();
    const e1 = { sessionID: id, system: [] as unknown[] };
    await b.fire("session:context", e1);
    expect(e1.system).toEqual([{ type: "text", text: "RESUME" }]);
    const e2 = { sessionID: id, system: [] as unknown[] };
    await b.fire("session:context", e2);
    expect(e2.system).toEqual([]);
  });
});

// ─── Instruction entries ─────────────────────────────────────────────────────

describe("instruction entries (with the API)", () => {
  const ops = (calls: EntryCall[]) =>
    calls.filter((c) => c.op !== "list").map((c) => `${c.op}:${c.key}`);

  function ownSession(b: Awaited<ReturnType<typeof boot>>): string {
    const created = clone(events.events["session.created"]);
    created.location.directory = tmp;
    created.data.location.directory = tmp;
    b.stream.push(created);
    return created.data.sessionID;
  }

  it("the prompt hook puts sentinal-plan; the context hook pushes no Sentinal parts", async () => {
    writePlan();
    const b = await boot(fakeSidecar(), { entries: {} });
    let blocks = 0;
    b.engine.systemBlocks = async () => {
      blocks++;
      return ["X"];
    };
    await b.fire("session:prompt", { sessionID: "ses_1" });
    expect(ops(b.entryCalls)).toEqual(["put:sentinal-plan"]);
    expect(String(b.entryCalls.at(-1)!.value)).toStartWith(
      "[Sentinal] Active plan: ",
    );
    const e = { sessionID: "ses_1", system: [{ type: "text", text: "x" }] };
    await b.fire("session:context", e);
    expect(e.system).toEqual([{ type: "text", text: "x" }]);
    expect(blocks).toBe(0);
  });

  it("execute.after syncs (completed and error)", async () => {
    const b = await boot(fakeSidecar(), { entries: {} });
    const e = clone(toolHooks.afterEditCompleted);
    b.engine.afterTool = async () => ({ pending: Promise.resolve() });
    b.engine.captureToolFailure = async () => true;
    let n = 0;
    b.engine.systemEntries = async () => {
      n++;
      return [{ key: "sentinal-plan", text: `P${n}` }];
    };
    await b.fire("tool:execute.after", e);
    await b.fire("tool:execute.after", clone(toolHooks.afterEditMismatchError));
    expect(ops(b.entryCalls)).toEqual([
      "put:sentinal-plan",
      "put:sentinal-plan",
    ]);
  });

  it("a rejected put moves that session to the context hook, never both channels", async () => {
    const b = await boot(fakeSidecar(), { entries: { failPut: true } });
    b.engine.systemEntries = async () => [{ key: "sentinal-plan", text: "P" }];
    let blocks = 0;
    b.engine.systemBlocks = async () => {
      blocks++;
      return ["P"];
    };
    await b.fire("session:prompt", { sessionID: "ses_1" });
    const e1 = { sessionID: "ses_1", system: [] as unknown[] };
    await b.fire("session:context", e1);
    expect(e1.system).toEqual([{ type: "text", text: "P" }]);
    expect(blocks).toBe(0);
    // Next turn: no entry calls, the hook pushes once.
    b.entryCalls.length = 0;
    await b.fire("session:prompt", { sessionID: "ses_1" });
    const e2 = { sessionID: "ses_1", system: [] as unknown[] };
    await b.fire("session:context", e2);
    expect(b.entryCalls).toEqual([]);
    expect(e2.system).toEqual([{ type: "text", text: "P" }]);
    expect(blocks).toBe(1);
  });

  it("hints: put at execute.after, removed at the next sync after step.started", async () => {
    const b = await boot(fakeSidecar(), { entries: {} });
    const id = ownSession(b);
    await settle();
    b.engine.afterTool = async () => ({ pending: Promise.resolve() });
    let hints: string[] = ["HINT"];
    b.engine.systemEntries = async () => {
      const h = hints;
      hints = [];
      return h.length ? [{ key: "sentinal-hints", text: h.join("\n\n") }] : [];
    };
    const after = () => {
      const e = clone(toolHooks.afterEditCompleted);
      e.sessionID = id;
      return b.fire("tool:execute.after", e);
    };
    await after();
    expect(ops(b.entryCalls)).toEqual(["put:sentinal-hints"]);
    const c = { sessionID: id, system: [] as unknown[] };
    await b.fire("session:context", c);
    expect(c.system).toEqual([]);
    b.entryCalls.length = 0;
    await after(); // same step — not yet sent
    expect(ops(b.entryCalls)).toEqual([]);
    b.stream.push({ type: "session.step.started", data: { sessionID: id } });
    await settle();
    await after();
    expect(ops(b.entryCalls)).toEqual(["remove:sentinal-hints"]);
  });

  it("compaction puts sentinal-resume; removed at the first sync after the next step.started", async () => {
    const b = await boot(fakeSidecar(), { entries: {} });
    const id = ownSession(b);
    await settle();
    b.engine.systemEntries = async () => [];
    b.engine.compactionContext = async () => ["C"];
    let auto = 0;
    b.engine.autocontinue = async () => {
      auto++;
      return { shouldContinue: true, context: ["RESUME"] };
    };
    const c = { sessionID: id, system: [] as unknown[] };
    await b.fire("session:compaction", c);
    expect(c.system).toEqual([{ type: "text", text: "C" }]);
    expect(ops(b.entryCalls)).toEqual(["put:sentinal-resume"]);
    expect(b.entryCalls.at(-1)!.value).toBe("RESUME");
    const ended = clone(events.events["session.compaction.ended"]);
    ended.data.sessionID = id;
    b.stream.push(ended);
    await settle();
    // Not queued for the hook too.
    const ctx1 = { sessionID: id, system: [] as unknown[] };
    await b.fire("session:context", ctx1);
    expect(ctx1.system).toEqual([]);
    expect(auto).toBe(1);
    b.entryCalls.length = 0;
    await b.fire("session:prompt", { sessionID: id });
    expect(ops(b.entryCalls)).toEqual([]);
    b.stream.push({ type: "session.step.started", data: { sessionID: id } });
    await settle();
    await b.fire("session:prompt", { sessionID: id });
    expect(ops(b.entryCalls)).toEqual(["remove:sentinal-resume"]);
  });

  it("session.deleted forgets the session (next sync reconciles again)", async () => {
    const b = await boot(fakeSidecar(), { entries: {} });
    const id = ownSession(b);
    await settle();
    b.engine.systemEntries = async () => [{ key: "sentinal-plan", text: "P" }];
    await b.fire("session:prompt", { sessionID: id });
    b.stream.push({ type: "session.deleted", data: { sessionID: id } });
    await settle();
    b.entryCalls.length = 0;
    await b.fire("session:prompt", { sessionID: id });
    expect(b.entryCalls.map((c) => c.op)).toEqual(["list", "put"]);
  });

  it("unload removes owned sessions' entries, bounded", async () => {
    const b = await boot(fakeSidecar(), { entries: { hangRemove: true } });
    const id = ownSession(b);
    await settle();
    b.engine.systemEntries = async () => [{ key: "sentinal-plan", text: "P" }];
    await b.fire("session:prompt", { sessionID: id });
    const start = Date.now();
    await b.cleanup();
    expect(Date.now() - start).toBeLessThan(4000);
    expect(ops(b.entryCalls)).toContain("remove:sentinal-plan");
  });
});

describe("without the API", () => {
  it("pushes the blocks in the context hook exactly once per turn", async () => {
    const b = await boot();
    let blocks = 0;
    b.engine.systemBlocks = async () => {
      blocks++;
      return ["A"];
    };
    let entriesCalls = 0;
    b.engine.systemEntries = async () => {
      entriesCalls++;
      return [];
    };
    await b.fire("session:prompt", { sessionID: "ses_1" });
    await b.fire("tool:execute.after", clone(toolHooks.afterEditMismatchError));
    const e = { sessionID: "ses_1", system: [] as unknown[] };
    await b.fire("session:context", e);
    expect(e.system).toEqual([{ type: "text", text: "A" }]);
    expect(blocks).toBe(1);
    expect(entriesCalls).toBe(0);
  });
});

// ─── Enforcing stop-guard ────────────────────────────────────────────────────

describe("experimental.idle stop-guard", () => {
  const SID = sessionHooks.idleNoBackground.e.sessionID;
  const idle = () => clone(sessionHooks.idleNoBackground.e);

  it("nudges at most 3 times per fingerprint, then raises one notification", async () => {
    const specId = writePlan();
    const sc = fakeSidecar({
      getCurrentSpec: async () => ({ id: specId, sessionId: SID }),
    });
    const b = await boot(sc);
    for (let i = 0; i < 5; i++)
      await b.fire("session:experimental.idle", idle());
    expect(b.synthetic).toHaveLength(NUDGE_BUDGET);
    expect(b.synthetic.map((s) => s.sessionID)).toEqual([SID, SID, SID]);
    expect(b.synthetic[0]!.text).toEndWith("— resume the plan.");
    expect(b.synthetic[1]!.text).toContain("/pause");
    expect(b.synthetic[2]!.text).toStartWith("[Sentinal] Final reminder:");
    const notes = sc.calls.insertNotification ?? [];
    expect(notes).toHaveLength(1);
    expect(notes[0]![0]).toMatchObject({
      type: "warning",
      source: "stop-guard",
      projectPath: b.engine.roots.identity,
      sessionId: SID,
    });
  });

  it("resets the budget when the fingerprint changes (progress)", async () => {
    const b = await boot();
    let fp = "plan|IN_PROGRESS|1/3";
    b.engine.idleDecision = async () => ({
      block: true,
      reason: "R",
      fingerprint: fp,
    });
    for (let i = 0; i < 4; i++)
      await b.fire("session:experimental.idle", idle());
    expect(b.synthetic).toHaveLength(3);
    fp = "plan|IN_PROGRESS|2/3";
    await b.fire("session:experimental.idle", idle());
    expect(b.synthetic).toHaveLength(4);
    expect(b.synthetic[3]!.text).toBe(nudgeText(1, "R"));
    // A non-blocking decision resets too.
    b.engine.idleDecision = async () => ({ block: false });
    await b.fire("session:experimental.idle", idle());
    expect(b.engine.session(SID).nudge).toEqual({
      fingerprint: null,
      count: 0,
    });
  });

  it("never nudges with background work", async () => {
    const b = await boot();
    let asked = 0;
    b.engine.idleDecision = async () => {
      asked++;
      return { block: true, reason: "R", fingerprint: "f" };
    };
    await b.fire(
      "session:experimental.idle",
      clone(sessionHooks.idleWithShellBackground.e),
    );
    expect(b.synthetic).toHaveLength(0);
    expect(asked).toBe(0);
  });

  it("never nudges a subagent (session.created parentID)", async () => {
    const b = await boot();
    b.engine.idleDecision = async () => ({
      block: true,
      reason: "R",
      fingerprint: "f",
    });
    const child = clone(events.events["session.created(child)"]);
    child.location.directory = tmp;
    child.data.location.directory = tmp;
    b.stream.push(child);
    await settle();
    await b.fire("session:experimental.idle", {
      sessionID: child.data.sessionID,
      background: [],
    });
    expect(b.synthetic).toHaveLength(0);
    expect(b.gets).toEqual([]);
  });

  it("asks ctx.session.get once for an unseen session", async () => {
    const b = await boot(fakeSidecar(), {
      sessions: { ses_kid: { parentID: "ses_parent" } },
    });
    b.engine.idleDecision = async () => ({
      block: true,
      reason: "R",
      fingerprint: "f",
    });
    await b.fire("session:experimental.idle", {
      sessionID: "ses_kid",
      background: [],
    });
    await b.fire("session:experimental.idle", {
      sessionID: "ses_kid",
      background: [],
    });
    expect(b.synthetic).toHaveLength(0);
    expect(b.gets).toEqual(["ses_kid"]);
    await b.fire("session:experimental.idle", {
      sessionID: "ses_top",
      background: [],
    });
    expect(b.synthetic).toHaveLength(1);
  });
});

// ─── Lifecycle events ────────────────────────────────────────────────────────

describe("event subscription", () => {
  it("subscribes to the lifecycle types", async () => {
    const b = await boot();
    expect(b.stream.subscriptions[0]?.types).toEqual([
      "session.created",
      "session.deleted",
      "session.compaction.ended",
      "session.step.started",
    ]);
  });

  it("ignores events from another location, handles owned ones", async () => {
    const b = await boot();
    const created: string[] = [];
    const deleted: string[] = [];
    const origCreated = b.engine.sessionCreated;
    b.engine.sessionCreated = (info) => {
      created.push(info.sessionID);
      return origCreated(info);
    };
    b.engine.sessionDeleted = async (id) => {
      deleted.push(id);
    };
    const foreign = clone(events.events["session.created"]);
    foreign.data.sessionID = "ses_foreign";
    foreign.location.directory = other;
    foreign.data.location.directory = other;
    b.stream.push(foreign);
    const mine = clone(events.events["session.created"]);
    mine.data.sessionID = "ses_mine";
    mine.location.directory = tmp;
    mine.data.location.directory = tmp;
    b.stream.push(mine);
    b.stream.push({
      type: "session.deleted",
      data: { sessionID: "ses_foreign" },
    });
    b.stream.push({ type: "session.deleted", data: { sessionID: "ses_mine" } });
    await settle();
    expect(created).toEqual(["ses_mine"]);
    expect(deleted).toEqual(["ses_mine"]);
  });

  it("cleanup aborts the loop and ends owned sessions (not the sidecar)", async () => {
    const sc = fakeSidecar();
    const b = await boot(sc);
    const mine = clone(events.events["session.created"]);
    mine.location.directory = tmp;
    mine.data.location.directory = tmp;
    b.stream.push(mine);
    await settle();
    await b.cleanup();
    await settle();
    expect(b.stream.ended).toBe(true);
    expect((sc.calls.endSession ?? []).map((c) => c[0])).toContain(
      mine.data.sessionID,
    );
  });
});

// ─── Transforms ──────────────────────────────────────────────────────────────

describe("transforms", () => {
  it("registers sentinal_tdd_status with a JSON Schema input", async () => {
    const b = await boot(
      fakeSidecar({
        getTddState: async () => ({
          state: "RED_CONFIRMED",
          hasActiveSpec: true,
        }),
      }),
    );
    expect(b.tools).toHaveLength(1);
    const t = b.tools[0]!;
    expect(t.name).toBe("sentinal_tdd_status");
    expect(t.input).toMatchObject({
      type: "object",
      properties: {
        file_path: { type: "string" },
        spec_id: { type: "string" },
      },
    });
    expect(typeof t.input.properties.file_path.description).toBe("string");
    const r = await t.execute({ file_path: "/x/a.ts" }, {});
    expect(r.content).toContain("RED_CONFIRMED");
  });

  it("turns Code Mode off for the sentinal MCP server only (F12)", async () => {
    const servers: Record<string, Record<string, unknown>> = {
      sentinal: { type: "local" },
      other: { type: "local" },
    };
    await boot(fakeSidecar(), { mcpServers: servers });
    expect(servers.sentinal).toEqual({ type: "local", codemode: false });
    expect(servers.other).toEqual({ type: "local" });
    await boot(fakeSidecar(), { mcpServers: {} });
  });
});

describe("robustness", () => {
  it("resolves when ctx.session.hook throws, keeping the tool hooks", async () => {
    const b = await boot(fakeSidecar(), { sessionHookThrows: true });
    expect(b.hooks.has("tool:execute.before")).toBe(true);
    expect(b.hooks.has("session:experimental.idle")).toBe(false);
  });

  it("resolves with an empty context", async () => {
    const engine = createSentinalEngine({
      directory: tmp,
      worktree: tmp,
      host: createV2Host({ location: { directory: tmp } }),
      sessionMode: "v2-real",
      autoStart: false,
    });
    const cleanup = await registerSentinal(
      { location: { directory: tmp } },
      engine,
    );
    await cleanup();
  });
});
