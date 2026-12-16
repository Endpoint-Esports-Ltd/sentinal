/**
 * OpenCode 2 standing context over instruction entries — the orchestration
 * between the engine's keyed `systemEntries`, the per-session `EntrySync`
 * and the `context` hook fallback channel.
 *
 * Binding: "Spike Decisions" of
 * docs/plans/2026-12-16-opencode-v2-instruction-entries.md:
 *   • sync at the `prompt` hook and `tool.execute.after` (never the `context`
 *     hook — OpenCode snapshots entries at step start, before it);
 *   • the `context` hook pushes only a session's `pending` fallback texts; a
 *     fallback session with no sync this turn produces there (today's
 *     `systemBlocks`), so the one-shot producers run exactly once per turn;
 *   • hints (`sentinal-hints`) are put at a sync and removed at a LATER sync —
 *     after a `session.step.started` (the request carrying them was built) or
 *     at the next `prompt` sync (a new turn); never put+removed in one sync;
 *   • resume (`sentinal-resume`) is put from the `compaction` hook and
 *     removed at the first sync after a `session.step.started` observed after
 *     `session.compaction.ended`. Fallback sessions keep `takeContext`.
 *
 * Syncs of one session are serialized. ⛔ No runtime `@opencode/*` import.
 */

import type { SentinalEngine } from "../engine/engine.js";
import { ENTRY_KEYS } from "../engine/context.js";
import { debugLog, errorMessage } from "../engine/host.js";
import type { EntryBlock, EntrySync, EntrySyncCtx } from "./entries.js";
import type { V2Ctx } from "./types.js";

export type ContextSyncEngine = Pick<
  SentinalEngine,
  "systemEntries" | "systemBlocks" | "autocontinue"
>;

/** `prompt` = a new turn; `after` = `tool.execute.after`. */
export type SyncKind = "prompt" | "after";

export interface ContextSync {
  sync(sessionID: string, kind: SyncKind): Promise<void>;
  /** Texts the `context` hook must push for this step (then cleared). */
  contextTexts(sessionID: string): Promise<string[]>;
  /** `compaction` hook: put `sentinal-resume` (entries-mode sessions). */
  compaction(sessionID: string): Promise<void>;
  /** `session.step.started` for an owned session. */
  stepStarted(sessionID: string): void;
  /** `session.compaction.ended`: true when resume is handled as an entry. */
  compactionEnded(sessionID: string): boolean;
  deleted(sessionID: string): void;
  /** Best-effort removal of every entry of these sessions, bounded. */
  unload(sessionIDs: Iterable<string>, timeoutMs?: number): Promise<void>;
}

type ResumeState = "none" | "put" | "ended" | "armed";

interface State {
  /** Texts produced by a sync for the next `context` hook (fallback switch). */
  pending: string[] | null;
  hintsLive: boolean;
  hintsArmed: boolean;
  resume: ResumeState;
  /** compaction.ended arrived before the queued resume put ran. */
  endedEarly: boolean;
  /** The compaction hook ran in entries mode (resume handled there). */
  resumeHandled: boolean;
  chain: Promise<unknown>;
}

/**
 * `EntrySync`'s structural view of `ctx.session.instructions.entry`. Values
 * are always strings (valid JSON values); method calls keep their receiver.
 */
export function entrySyncCtx(ctx: V2Ctx): EntrySyncCtx {
  const entry = ctx.session?.instructions?.entry;
  if (!entry) return {};
  return {
    session: {
      instructions: {
        entry: {
          ...(typeof entry.put === "function" && {
            put: (i) => entry.put({ ...i, value: String(i.value) }),
          }),
          ...(typeof entry.remove === "function" && {
            remove: (i) => entry.remove(i),
          }),
          ...(typeof entry.list === "function" && {
            list: (i) => entry.list(i),
          }),
        },
      },
    },
  };
}

const MAX_SESSIONS = 256;
export const UNLOAD_TIMEOUT_MS = 1000;

export function createContextSync(opts: {
  entries: EntrySync;
  engine: ContextSyncEngine;
}): ContextSync {
  const { entries, engine } = opts;
  const states = new Map<string, State>();

  const stateOf = (id: string): State => {
    let s = states.get(id);
    if (s) states.delete(id);
    else
      s = {
        pending: null,
        hintsLive: false,
        hintsArmed: false,
        resume: "none",
        resumeHandled: false,
        endedEarly: false,
        chain: Promise.resolve(),
      };
    states.set(id, s);
    while (states.size > MAX_SESSIONS) {
      const oldest = states.keys().next().value;
      if (oldest === undefined) break;
      states.delete(oldest);
    }
    return s;
  };

  const serialize = (s: State, fn: () => Promise<void>): Promise<void> => {
    const next = s.chain.then(fn, fn).catch((e) => {
      debugLog(`v2 context sync failed: ${errorMessage(e)}`);
    });
    s.chain = next;
    return next;
  };

  const addPending = (s: State, texts: string[]): void => {
    if (texts.length) s.pending = [...(s.pending ?? []), ...texts];
  };

  async function runSync(id: string, s: State, kind: SyncKind): Promise<void> {
    if (entries.mode(id) === "fallback") return; // the context hook produces
    const desired: EntryBlock[] = await engine.systemEntries(id);
    const keep: string[] = [];
    const newHints = desired.some((e) => e.key === ENTRY_KEYS.hints);
    const removeHints =
      !newHints && s.hintsLive && (s.hintsArmed || kind === "prompt");
    if (s.hintsLive && !newHints && !removeHints) keep.push(ENTRY_KEYS.hints);
    const removeResume = s.resume === "armed";
    if (s.resume !== "none" && !removeResume) keep.push(ENTRY_KEYS.resume);

    const r = await entries.sync(id, desired, { keep });
    if (r.mode === "fallback") {
      addPending(s, r.pending);
      return;
    }
    if (newHints) {
      s.hintsLive = true;
      s.hintsArmed = false;
    } else if (removeHints) {
      s.hintsLive = false;
      s.hintsArmed = false;
    }
    if (removeResume) s.resume = "none";
  }

  return {
    sync(id, kind) {
      const s = stateOf(id);
      return serialize(s, () => runSync(id, s, kind));
    },

    async contextTexts(id) {
      const s = stateOf(id);
      await s.chain;
      if (s.pending) {
        const out = s.pending;
        s.pending = null;
        return out;
      }
      if (entries.mode(id) !== "fallback") return [];
      try {
        // Stale entries (cleanup failed on the switch) still carry their text:
        // keep the stale-entry rule on EVERY later turn, not just the switch.
        if (entries.hasStale(id))
          return entries.fallbackTexts(id, await engine.systemEntries(id));
        return await engine.systemBlocks(id);
      } catch (e) {
        debugLog(`v2 context blocks failed: ${errorMessage(e)}`);
        return [];
      }
    },

    compaction(id) {
      const s = stateOf(id);
      // Claimed synchronously, before queueing: compaction.ended may arrive
      // while this task is still queued, and must not compute resume twice.
      if (entries.mode(id) !== "fallback") s.resumeHandled = true;
      return serialize(s, async () => {
        if (entries.mode(id) === "fallback") {
          s.resumeHandled = false;
          return;
        }
        const { context } = await engine.autocontinue(id);
        if (context.length === 0) {
          s.endedEarly = false;
          return;
        }
        const r = await entries.put(id, {
          key: ENTRY_KEYS.resume,
          text: context.join("\n\n"),
        });
        // A rejected put: the session is now fallback and compaction.ended
        // queues the resume for the context hook (takeContext) instead.
        if (r.mode === "entries") s.resume = s.endedEarly ? "ended" : "put";
        else s.resumeHandled = false;
        s.endedEarly = false;
      });
    },

    stepStarted(id) {
      const s = states.get(id);
      if (!s) return;
      if (s.hintsLive) s.hintsArmed = true;
      if (s.resume === "ended") s.resume = "armed";
    },

    compactionEnded(id) {
      const s = states.get(id);
      if (!s || !s.resumeHandled) return false;
      s.resumeHandled = false;
      if (entries.mode(id) === "fallback") return false;
      if (s.resume === "put") s.resume = "ended";
      else if (s.resume === "none") s.endedEarly = true; // put still queued
      return true;
    },

    deleted(id) {
      states.delete(id);
      entries.forget(id);
    },

    async unload(ids, timeoutMs = UNLOAD_TIMEOUT_MS) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        Promise.all([...ids].map((id) => entries.removeAll(id))),
        new Promise<void>((r) => {
          timer = setTimeout(r, timeoutMs);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
