import { describe, expect, it } from "bun:test";
import { ENTRY_KEYS } from "../engine/context.js";
import { createContextSync, type ContextSyncEngine } from "./context-sync.js";
import {
  createEntrySync,
  PLAN_SUPERSEDES_SUFFIX,
  type EntrySyncCtx,
} from "./entries.js";

type Call = { op: "put" | "remove" | "list"; key?: string; value?: unknown };

interface ApiOpts {
  failPut?: (key: string) => boolean;
  hangRemove?: boolean;
}

/** A recording `instructions.entry` API; `calls` is reset per window by the test. */
function fakeApi(o: ApiOpts = {}) {
  const calls: Call[] = [];
  const ctx: EntrySyncCtx = {
    session: {
      instructions: {
        entry: {
          put: async (i: { key: string; value: unknown }) => {
            calls.push({ op: "put", key: i.key, value: i.value });
            if (o.failPut?.(i.key)) throw new Error("SchemaError");
          },
          remove: async (i: { key: string }) => {
            calls.push({ op: "remove", key: i.key });
            if (o.hangRemove) await new Promise(() => {});
          },
          list: async () => {
            calls.push({ op: "list" });
            return [];
          },
        },
      },
    },
  };
  return { ctx, calls };
}

const PLAN = { key: ENTRY_KEYS.plan, text: "[Sentinal] Active plan: p" };

/** An engine whose hints drain once, like the real one. */
function fakeEngine() {
  const counts = { entries: 0, blocks: 0, autocontinue: 0 };
  let hints: string[] = [];
  let resume: string[] = ["RESUME"];
  const engine: ContextSyncEngine = {
    systemEntries: async () => {
      counts.entries++;
      const h = hints;
      hints = [];
      return [
        ...(h.length ? [{ key: ENTRY_KEYS.hints, text: h.join("\n\n") }] : []),
        PLAN,
      ];
    },
    systemBlocks: async () => {
      counts.blocks++;
      const h = hints;
      hints = [];
      return [...h, PLAN.text];
    },
    autocontinue: async () => {
      counts.autocontinue++;
      return { shouldContinue: true, context: resume };
    },
  };
  return {
    engine,
    counts,
    queueHint: (t: string) => hints.push(t),
    setResume: (r: string[]) => (resume = r),
  };
}

function setup(o: ApiOpts & { noApi?: boolean } = {}) {
  const api = fakeApi(o);
  const eng = fakeEngine();
  const entries = createEntrySync(o.noApi ? {} : api.ctx);
  const cs = createContextSync({ entries, engine: eng.engine });
  return { ...api, ...eng, entries, cs };
}

const S = "ses_1";
const ops = (calls: Call[]) =>
  calls.filter((c) => c.op !== "list").map((c) => `${c.op}:${c.key}`);

describe("entries mode", () => {
  it("the prompt sync puts sentinal-plan and the context hook pushes nothing", async () => {
    const t = setup();
    await t.cs.sync(S, "prompt");
    expect(ops(t.calls)).toEqual([`put:${ENTRY_KEYS.plan}`]);
    expect(await t.cs.contextTexts(S)).toEqual([]);
    expect(t.counts.blocks).toBe(0);
    expect(t.counts.entries).toBe(1);
  });

  it("an unchanged desired set makes no calls on the next sync", async () => {
    const t = setup();
    await t.cs.sync(S, "prompt");
    t.calls.length = 0;
    await t.cs.sync(S, "after");
    expect(ops(t.calls)).toEqual([]);
  });

  it("subagent sessions sync like any session", async () => {
    const t = setup();
    await t.cs.sync("ses_child", "prompt");
    expect(ops(t.calls)).toEqual([`put:${ENTRY_KEYS.plan}`]);
  });
});

describe("fallback (no API)", () => {
  it("never syncs; the context hook pushes today's blocks exactly once per turn", async () => {
    const t = setup({ noApi: true });
    t.queueHint("H1");
    await t.cs.sync(S, "prompt");
    expect(t.counts.entries).toBe(0);
    expect(await t.cs.contextTexts(S)).toEqual(["H1", PLAN.text]);
    expect(t.counts.blocks).toBe(1);
    await t.cs.sync(S, "after");
    expect(await t.cs.contextTexts(S)).toEqual([PLAN.text]);
    expect(t.counts.blocks).toBe(2);
  });

  it("a rejected put switches that session to the hook, never both channels in one turn", async () => {
    const t = setup({ failPut: (k) => k === ENTRY_KEYS.plan });
    await t.cs.sync(S, "prompt");
    // The put failed: nothing is stored as an entry …
    expect(t.entries.mode(S)).toBe("fallback");
    // … and this turn's text arrives via the hook, produced once.
    expect(await t.cs.contextTexts(S)).toEqual([PLAN.text]);
    expect(t.counts.entries).toBe(1);
    expect(t.counts.blocks).toBe(0);
    // Next turn: no sync, the hook produces.
    t.calls.length = 0;
    await t.cs.sync(S, "prompt");
    expect(t.calls).toEqual([]);
    expect(await t.cs.contextTexts(S)).toEqual([PLAN.text]);
    expect(t.counts.entries).toBe(1);
    expect(t.counts.blocks).toBe(1);
  });
});

describe("fallback after a failed cleanup (stale entries)", () => {
  it("keeps the stale-entry rule on every later turn: plan with suffix, never twice", async () => {
    const calls: Call[] = [];
    let failing = false;
    const ctx: EntrySyncCtx = {
      session: {
        instructions: {
          entry: {
            put: async (i: { key: string }) => {
              calls.push({ op: "put", key: i.key });
              if (failing) throw new Error("boom");
            },
            remove: async () => {
              throw new Error("still boom");
            },
            list: async () => [],
          },
        },
      },
    };
    const eng = fakeEngine();
    const entries = createEntrySync(ctx);
    const cs = createContextSync({ entries, engine: eng.engine });
    await cs.sync(S, "prompt"); // plan written as an entry
    failing = true;
    eng.queueHint("H1");
    await cs.sync(S, "after"); // hints put fails → fallback, plan stale
    expect(entries.mode(S)).toBe("fallback");
    const suffixed = PLAN.text + PLAN_SUPERSEDES_SUFFIX;
    expect(await cs.contextTexts(S)).toEqual(["H1", suffixed]);
    for (let turn = 0; turn < 2; turn++) {
      await cs.sync(S, "prompt");
      const texts = await cs.contextTexts(S);
      expect(texts).toEqual([suffixed]);
      expect(texts).not.toContain(PLAN.text);
    }
  });
});

describe("hints (Decision 2)", () => {
  it("are put at execute.after and removed at a later sync after the next step started", async () => {
    const t = setup();
    await t.cs.sync(S, "prompt");
    t.calls.length = 0;
    t.queueHint("HINT");
    await t.cs.sync(S, "after");
    expect(ops(t.calls)).toEqual([`put:${ENTRY_KEYS.hints}`]);
    expect(await t.cs.contextTexts(S)).toEqual([]);
    // Another execute.after of the same step: the request with the hint
    // has not been sent yet — keep it.
    t.calls.length = 0;
    await t.cs.sync(S, "after");
    expect(ops(t.calls)).toEqual([]);
    t.cs.stepStarted(S);
    await t.cs.sync(S, "after");
    expect(ops(t.calls)).toEqual([`remove:${ENTRY_KEYS.hints}`]);
  });

  it("a prompt sync (new turn) removes live hints", async () => {
    const t = setup();
    t.queueHint("HINT");
    await t.cs.sync(S, "after");
    t.calls.length = 0;
    await t.cs.sync(S, "prompt");
    expect(ops(t.calls)).toEqual([`remove:${ENTRY_KEYS.hints}`]);
  });

  it("never puts and removes hints in one sync", async () => {
    const t = setup();
    t.queueHint("H1");
    await t.cs.sync(S, "after");
    t.cs.stepStarted(S);
    t.queueHint("H2");
    t.calls.length = 0;
    await t.cs.sync(S, "after");
    expect(ops(t.calls)).toEqual([`put:${ENTRY_KEYS.hints}`]);
    expect(t.calls[0]!.value).toBe("H2");
  });

  it("go to the hook in a session that falls back", async () => {
    const t = setup({ failPut: () => true });
    t.queueHint("HINT");
    await t.cs.sync(S, "after");
    expect(await t.cs.contextTexts(S)).toEqual(["HINT", PLAN.text]);
  });
});

describe("resume (Decision 3)", () => {
  it("the compaction hook puts sentinal-resume; removed after the next step.started", async () => {
    const t = setup();
    await t.cs.sync(S, "prompt");
    t.calls.length = 0;
    await t.cs.compaction(S);
    expect(ops(t.calls)).toEqual([`put:${ENTRY_KEYS.resume}`]);
    expect(t.calls[0]!.value).toBe("RESUME");
    // A step.started BEFORE compaction.ended does not arm the removal.
    t.cs.stepStarted(S);
    expect(t.cs.compactionEnded(S)).toBe(true);
    t.calls.length = 0;
    await t.cs.sync(S, "prompt"); // the prompt that precedes the request
    expect(ops(t.calls)).toEqual([]);
    t.cs.stepStarted(S);
    await t.cs.sync(S, "after");
    expect(ops(t.calls)).toEqual([`remove:${ENTRY_KEYS.resume}`]);
    expect(t.counts.autocontinue).toBe(1);
  });

  it("an empty resume context puts nothing but is still handled", async () => {
    const t = setup();
    t.setResume([]);
    await t.cs.compaction(S);
    expect(ops(t.calls)).toEqual([]);
    expect(t.cs.compactionEnded(S)).toBe(true);
  });

  it("fallback sessions keep the takeContext path", async () => {
    const t = setup({ noApi: true });
    await t.cs.compaction(S);
    expect(t.counts.autocontinue).toBe(0);
    expect(t.cs.compactionEnded(S)).toBe(false);
  });

  it("compaction.ended arriving while the compaction put is still queued: handled once, removal still armed", async () => {
    const t = setup();
    await t.cs.sync(S, "prompt");
    t.calls.length = 0;
    const pending = t.cs.compaction(S); // not awaited: the put is queued
    expect(t.cs.compactionEnded(S)).toBe(true);
    await pending;
    expect(ops(t.calls)).toEqual([`put:${ENTRY_KEYS.resume}`]);
    expect(t.counts.autocontinue).toBe(1);
    t.calls.length = 0;
    t.cs.stepStarted(S);
    await t.cs.sync(S, "after");
    expect(ops(t.calls)).toEqual([`remove:${ENTRY_KEYS.resume}`]);
  });

  it("without a compaction hook run, compaction.ended is not handled", () => {
    const t = setup();
    expect(t.cs.compactionEnded(S)).toBe(false);
  });
});

describe("lifecycle", () => {
  it("deleted forgets the session (the next sync reconciles again)", async () => {
    const t = setup();
    await t.cs.sync(S, "prompt");
    t.cs.deleted(S);
    t.calls.length = 0;
    await t.cs.sync(S, "prompt");
    expect(t.calls.map((c) => c.op)).toEqual(["list", "put"]);
  });

  it("unload removes every entry, bounded by a timeout", async () => {
    const t = setup({ hangRemove: true });
    await t.cs.sync(S, "prompt");
    const start = Date.now();
    await t.cs.unload([S], 50);
    expect(Date.now() - start).toBeLessThan(1000);
    expect(ops(t.calls)).toContain(`remove:${ENTRY_KEYS.plan}`);
  });

  it("concurrent syncs of one session run one after another", async () => {
    const t = setup({ failPut: () => true });
    await Promise.all([t.cs.sync(S, "after"), t.cs.sync(S, "after")]);
    // Only the switching sync produced; the second saw fallback and skipped.
    expect(t.counts.entries).toBe(1);
    expect(await t.cs.contextTexts(S)).toEqual([PLAN.text]);
  });
});
