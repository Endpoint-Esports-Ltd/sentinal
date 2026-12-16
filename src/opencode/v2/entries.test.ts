import { describe, expect, it } from "bun:test";
import {
  createEntrySync,
  MAX_TRACKED_SESSIONS,
  PLAN_SUPERSEDES_SUFFIX,
  type EntryBlock,
  type EntrySyncCtx,
} from "./entries.js";

type Call = {
  op: "put" | "remove" | "list";
  sessionID: string;
  key?: string;
  value?: unknown;
};

interface FakeOpts {
  listed?: { key: string; value: unknown }[];
  listShape?: "array" | "data";
  failPut?: (key: string) => unknown;
  failRemove?: (key: string) => unknown;
  failList?: () => unknown;
  delayMs?: number;
}

function fakeCtx(opts: FakeOpts = {}): {
  ctx: EntrySyncCtx;
  calls: Call[];
  log: string[];
} {
  const calls: Call[] = [];
  const log: string[] = [];
  const wait = (): Promise<void> =>
    opts.delayMs
      ? new Promise((r) => setTimeout(r, opts.delayMs))
      : Promise.resolve();
  const ctx: EntrySyncCtx = {
    session: {
      instructions: {
        entry: {
          put: async (input: {
            sessionID: string;
            key: string;
            value: unknown;
          }) => {
            log.push(`put:${input.key}:start`);
            await wait();
            calls.push({ op: "put", ...input });
            log.push(`put:${input.key}:end`);
            const err = opts.failPut?.(input.key);
            if (err) throw err;
          },
          remove: async (input: { sessionID: string; key: string }) => {
            log.push(`remove:${input.key}:start`);
            await wait();
            calls.push({ op: "remove", ...input });
            log.push(`remove:${input.key}:end`);
            const err = opts.failRemove?.(input.key);
            if (err) throw err;
          },
          list: async (input: { sessionID: string }) => {
            calls.push({ op: "list", ...input });
            const err = opts.failList?.();
            if (err) throw err;
            const listed = opts.listed ?? [];
            return opts.listShape === "data" ? { data: listed } : listed;
          },
        },
      },
    },
  };
  return { ctx, calls, log };
}

const notFound = (): unknown =>
  Object.assign(new Error(""), {
    name: "Session.NotFoundError",
    _tag: "Session.NotFoundError",
  });
const schemaError = (): unknown =>
  Object.assign(new Error("bad"), { _tag: "SchemaError" });

const plan: EntryBlock = {
  key: "sentinal-plan",
  text: "[Sentinal] Active plan: A",
};
const routing: EntryBlock = { key: "sentinal-routing", text: "routing" };
const notes: EntryBlock = { key: "sentinal-notifications", text: "digest" };

const mutating = (calls: Call[]): Call[] =>
  calls.filter((c) => c.op !== "list");

describe("createEntrySync — entries mode", () => {
  it("first sync lists once and puts every desired block", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    const r = await sync.sync("s1", [plan, routing]);
    expect(r).toEqual({ mode: "entries", pending: [] });
    expect(calls.filter((c) => c.op === "list")).toHaveLength(1);
    expect(mutating(calls)).toEqual([
      { op: "put", sessionID: "s1", key: "sentinal-plan", value: plan.text },
      {
        op: "put",
        sessionID: "s1",
        key: "sentinal-routing",
        value: routing.text,
      },
    ]);
    expect(sync.mode("s1")).toBe("entries");
  });

  it("equal desired sets → zero calls", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    await sync.sync("s1", [plan, routing]);
    calls.length = 0;
    const r = await sync.sync("s1", [plan, routing]);
    expect(r).toEqual({ mode: "entries", pending: [] });
    expect(calls).toEqual([]);
  });

  it("one changed key → exactly one put", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    await sync.sync("s1", [plan, routing]);
    calls.length = 0;
    await sync.sync("s1", [{ key: "sentinal-plan", text: "B" }, routing]);
    expect(calls).toEqual([
      { op: "put", sessionID: "s1", key: "sentinal-plan", value: "B" },
    ]);
  });

  it("vanished key → one remove", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    await sync.sync("s1", [plan, routing]);
    calls.length = 0;
    await sync.sync("s1", [plan]);
    expect(calls).toEqual([
      { op: "remove", sessionID: "s1", key: "sentinal-routing" },
    ]);
    calls.length = 0;
    await sync.sync("s1", [plan]);
    expect(calls).toEqual([]);
  });

  it("keep option keeps a tracked key alive", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    await sync.sync("s1", [plan]);
    await sync.put("s1", { key: "sentinal-resume", text: "resume" });
    calls.length = 0;
    await sync.sync("s1", [plan], { keep: ["sentinal-resume"] });
    expect(calls).toEqual([]);
    await sync.sync("s1", [plan]);
    expect(calls).toEqual([
      { op: "remove", sessionID: "s1", key: "sentinal-resume" },
    ]);
  });

  it.each(["array", "data"] as const)(
    "reconciles from entry.list (%s shape): stale plan updated, stale routing removed, foreign key untouched",
    async (listShape) => {
      const { ctx, calls } = fakeCtx({
        listShape,
        listed: [
          { key: "sentinal-plan", value: "old plan" },
          { key: "sentinal-routing", value: "old routing" },
          { key: "sentinal-notifications", value: "digest" },
          { key: "other-plugin", value: "x" },
        ],
      });
      const sync = createEntrySync(ctx);
      await sync.sync("s1", [plan, notes]);
      expect(mutating(calls)).toEqual([
        { op: "put", sessionID: "s1", key: "sentinal-plan", value: plan.text },
        { op: "remove", sessionID: "s1", key: "sentinal-routing" },
      ]);
      calls.length = 0;
      await sync.sync("s1", [plan, notes]);
      expect(calls).toEqual([]);
    },
  );

  it("single-key put/remove helpers track state", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    const hints = { key: "sentinal-hints", text: "hint" };
    expect(await sync.put("s1", hints)).toEqual({
      mode: "entries",
      pending: [],
    });
    await sync.put("s1", hints);
    expect(mutating(calls)).toHaveLength(1);
    expect(await sync.remove("s1", "sentinal-hints")).toEqual({
      mode: "entries",
      pending: [],
    });
    await sync.remove("s1", "sentinal-hints");
    expect(mutating(calls).filter((c) => c.op === "remove")).toHaveLength(1);
  });

  it("removeAll removes tracked keys and never throws", async () => {
    const { ctx, calls } = fakeCtx({
      failRemove: (k) => (k === "sentinal-plan" ? new Error("x") : undefined),
    });
    const sync = createEntrySync(ctx);
    await sync.sync("s1", [plan, routing]);
    calls.length = 0;
    await sync.removeAll("s1");
    expect(calls.map((c) => c.key).sort()).toEqual([
      "sentinal-plan",
      "sentinal-routing",
    ]);
    await sync.removeAll("unknown");
  });

  it("serializes concurrent operations per session", async () => {
    const { ctx, log } = fakeCtx({ delayMs: 5 });
    const sync = createEntrySync(ctx);
    await Promise.all([
      sync.sync("s1", [plan, routing]),
      sync.sync("s1", [{ key: "sentinal-plan", text: "B" }]),
    ]);
    // Every call ends before the next one starts.
    for (let i = 0; i < log.length; i += 2) {
      expect(log[i]!.endsWith(":start")).toBe(true);
      expect(log[i + 1]).toBe(log[i]!.replace(":start", ":end"));
    }
    expect(log.filter((l) => l.endsWith(":start"))).toEqual([
      "put:sentinal-plan:start",
      "put:sentinal-routing:start",
      "put:sentinal-plan:start",
      "remove:sentinal-routing:start",
    ]);
  });
});

describe("createEntrySync — fallback", () => {
  it("missing API → every block pending, no calls", async () => {
    const sync = createEntrySync({ session: {} });
    expect(await sync.sync("s1", [plan, routing])).toEqual({
      mode: "fallback",
      pending: [plan.text, routing.text],
    });
    expect(sync.mode("s1")).toBe("fallback");
    const partial = createEntrySync({
      session: { instructions: { entry: { put: async () => {} } } },
    });
    expect((await partial.sync("s1", [plan])).mode).toBe("fallback");
  });

  it("a rejected put → fallback that sticks; cleanup removes written keys", async () => {
    const { ctx, calls } = fakeCtx({
      failPut: (k) => (k === "sentinal-routing" ? schemaError() : undefined),
    });
    const sync = createEntrySync(ctx);
    const r = await sync.sync("s1", [plan, routing]);
    expect(r).toEqual({ mode: "fallback", pending: [plan.text, routing.text] });
    expect(calls.filter((c) => c.op === "remove").map((c) => c.key)).toEqual([
      "sentinal-plan",
    ]);
    calls.length = 0;
    expect(await sync.sync("s1", [plan])).toEqual({
      mode: "fallback",
      pending: [plan.text],
    });
    expect(calls).toEqual([]);
    expect(sync.mode("s1")).toBe("fallback");
  });

  it("rejected put + rejected cleanup → only the plan text with suffix, never both ways", async () => {
    const { ctx } = fakeCtx({
      failPut: (k) =>
        k === "sentinal-notifications" ? new Error("boom") : undefined,
      failRemove: () => new Error("still boom"),
    });
    const sync = createEntrySync(ctx);
    const r = await sync.sync("s1", [plan, routing, notes]);
    expect(r.mode).toBe("fallback");
    // plan + routing were written and could not be removed: routing is dropped,
    // plan is re-sent with the supersede suffix; notes was never written.
    expect(r.pending).toEqual([plan.text + PLAN_SUPERSEDES_SUFFIX, notes.text]);
    expect(r.pending).not.toContain(plan.text);
    expect(r.pending).not.toContain(routing.text);
    const again = await sync.sync("s1", [plan, routing, notes]);
    expect(again.pending).toEqual([
      plan.text + PLAN_SUPERSEDES_SUFFIX,
      notes.text,
    ]);
  });

  it("a rejected list → fallback", async () => {
    const { ctx, calls } = fakeCtx({ failList: () => new Error("nope") });
    const sync = createEntrySync(ctx);
    expect(await sync.sync("s1", [plan])).toEqual({
      mode: "fallback",
      pending: [plan.text],
    });
    expect(mutating(calls)).toEqual([]);
  });

  it("Session.NotFoundError → forget the session, no fallback", async () => {
    const { ctx, calls } = fakeCtx({ failPut: () => notFound() });
    const sync = createEntrySync(ctx);
    expect(await sync.sync("s1", [plan])).toEqual({
      mode: "entries",
      pending: [],
    });
    expect(sync.mode("s1")).toBe("entries");
    calls.length = 0;
    await sync.sync("s1", [plan]);
    // Forgotten → reconciles again from scratch.
    expect(calls[0]!.op).toBe("list");
  });

  it("invalid key → fallback without calling the API", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    const bad = { key: "sentinal/Plan", text: "x" };
    expect(await sync.sync("s1", [bad])).toEqual({
      mode: "fallback",
      pending: ["x"],
    });
    expect(calls).toEqual([]);
  });

  it("oversize value → fallback without calling the API", async () => {
    const { ctx, calls } = fakeCtx();
    const sync = createEntrySync(ctx);
    const big = { key: "sentinal-rules-abc", text: "a".repeat(262_143) };
    expect((await sync.sync("s1", [big])).mode).toBe("fallback");
    expect(calls).toEqual([]);
    const exact = createEntrySync(fakeCtx().ctx);
    expect(
      (
        await exact.sync("s1", [
          { key: "sentinal-x", text: "a".repeat(262_142) },
        ])
      ).mode,
    ).toBe("entries");
  });

  it("forget drops the session state", async () => {
    const sync = createEntrySync({ session: {} });
    await sync.sync("s1", [plan]);
    sync.forget("s1");
    const { ctx } = fakeCtx({ failPut: () => new Error("x") });
    const s2 = createEntrySync(ctx);
    await s2.sync("s1", [plan]);
    s2.forget("s1");
    expect(s2.mode("s1")).toBe("entries");
  });
});

describe("eviction", () => {
  it("a fallback session stays in fallback (with its stale keys) after LRU eviction", async () => {
    const { ctx } = fakeCtx({
      failPut: (k) =>
        k === "sentinal-notifications" ? new Error("boom") : undefined,
      failRemove: () => new Error("still boom"),
    });
    const sync = createEntrySync(ctx);
    await sync.sync("s1", [plan, notes]);
    expect(sync.mode("s1")).toBe("fallback");
    for (let i = 0; i < MAX_TRACKED_SESSIONS + 5; i++)
      await sync.sync(`other-${i}`, [plan]);
    expect(sync.mode("s1")).toBe("fallback");
    const r = await sync.sync("s1", [plan, notes]);
    expect(r).toEqual({
      mode: "fallback",
      pending: [plan.text + PLAN_SUPERSEDES_SUFFIX, notes.text],
    });
  });
});
