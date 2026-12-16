/**
 * OpenCode 2 lifecycle events (`ctx.event.subscribe`).
 *
 * The stream is SERVER-WIDE (F4): an instance for location A also receives
 * location B's events, and `session.deleted` carries no location. So:
 *
 *   • `session.created` is handled only when its location resolves (realpath)
 *     to THIS instance's `ctx.location.directory`; the id is then OWNED;
 *   • `session.deleted` / `session.compaction.ended` only for owned ids;
 *   • `compaction.ended` queues `autocontinue`'s context for the next
 *     `context` hook of that session (V2 resumes by itself — F8) — unless
 *     the session's resume is already an instruction entry (`hooks`);
 *   • `session.step.started` (owned) arms one-shot entry removals.
 *
 * The loop runs in the background, logs errors and ends on abort.
 * ⛔ No runtime `@opencode/*` import; nothing reaching the SQLite store.
 */

import { realpathSync } from "node:fs";
import type { SentinalEngine } from "../engine/engine.js";
import { debugLog, errorMessage } from "../engine/host.js";
import type { V2Ctx, V2LifecycleEvent } from "./types.js";

export const LIFECYCLE_EVENT_TYPES = [
  "session.created",
  "session.deleted",
  "session.compaction.ended",
  "session.step.started",
] as const;

/** How long `stop()` waits for the loop to end after aborting. */
const STOP_TIMEOUT_MS = 1000;

/** Realpath, or the raw path when it cannot be resolved. */
export function safeRealpath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

export interface LifecycleLoop {
  /** Session ids created in this instance's location. */
  readonly owned: Set<string>;
  /** Queued autocontinue context for a session (returned once, then cleared). */
  takeContext(sessionID: string): string[];
  /** Abort the subscription; resolves when the loop has ended. */
  stop(): Promise<void>;
}

/** Callbacks into the instruction-entry sync (`context-sync.ts`). */
export interface LifecycleHooks {
  onStepStarted?(sessionID: string): void;
  /** true = resume handled as an entry; skip the `takeContext` queue. */
  onCompactionEnded?(sessionID: string): boolean;
  onDeleted?(sessionID: string): void;
}

export function startLifecycleLoop(
  ctx: V2Ctx,
  engine: SentinalEngine,
  hooks: LifecycleHooks = {},
): LifecycleLoop {
  const owned = new Set<string>();
  const pending = new Map<string, string[]>();
  const abort = new AbortController();
  const location = safeRealpath(ctx.location.directory);

  async function handle(ev: V2LifecycleEvent): Promise<void> {
    const id = ev.data?.sessionID;
    if (!id) return;
    if (ev.type === "session.created") {
      const dir = ev.data?.location?.directory ?? ev.location?.directory;
      if (!dir || safeRealpath(dir) !== location) return;
      owned.add(id);
      await engine.sessionCreated({
        sessionID: id,
        parentID: ev.data?.parentID ?? null,
        ...(ev.data?.title ? { title: ev.data.title } : {}),
      });
      return;
    }
    if (!owned.has(id)) return;
    if (ev.type === "session.deleted") {
      owned.delete(id);
      pending.delete(id);
      hooks.onDeleted?.(id);
      await engine.sessionDeleted(id);
    } else if (ev.type === "session.step.started") {
      hooks.onStepStarted?.(id);
    } else if (ev.type === "session.compaction.ended") {
      if (hooks.onCompactionEnded?.(id)) return;
      const result = await engine.autocontinue(id);
      if (result.context.length > 0) pending.set(id, result.context);
    }
  }

  async function run(): Promise<void> {
    const subscribe = ctx.event?.subscribe;
    if (!subscribe) {
      debugLog("v2: ctx.event.subscribe unavailable — lifecycle disabled");
      return;
    }
    try {
      const stream = subscribe({
        types: [...LIFECYCLE_EVENT_TYPES],
        signal: abort.signal,
      }) as AsyncIterable<V2LifecycleEvent>;
      for await (const ev of stream) {
        if (abort.signal.aborted) break;
        try {
          await handle(ev);
        } catch (e) {
          debugLog(`v2 event ${ev?.type} failed: ${errorMessage(e)}`);
        }
      }
    } catch (e) {
      if (!abort.signal.aborted)
        debugLog(`v2 event loop failed: ${errorMessage(e)}`);
    }
  }

  const done = run();

  return {
    owned,
    takeContext(id) {
      const ctxBlocks = pending.get(id) ?? [];
      pending.delete(id);
      return ctxBlocks;
    },
    async stop() {
      abort.abort();
      // A host iterator that ignores the signal must not hang unload.
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        done,
        new Promise<void>((r) => {
          timer = setTimeout(r, STOP_TIMEOUT_MS);
        }),
      ]);
      clearTimeout(timer);
    },
  };
}
