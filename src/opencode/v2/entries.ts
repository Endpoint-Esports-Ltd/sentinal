/**
 * Keeps a session's Sentinal instruction entries (OpenCode 2 experimental
 * `ctx.session.instructions.entry`) equal to a desired set, with minimal calls,
 * and falls back PER SESSION to the `context` hook when the API is unusable.
 *
 * Binding decisions: docs/plans/2026-12-16-opencode-v2-instruction-entries.md,
 * "Spike Decisions" (reconcile on first sync, key rule, value cap, error
 * handling). Ownership = the `sentinal-` key prefix; other keys are never
 * touched. A block is never delivered both as an entry and as a `pending`
 * fallback text.
 *
 * ⛔ No runtime `@opencode/*` import — the ctx is typed structurally here.
 */

import { debugLog, errorMessage } from "../engine/host.js";

/** One keyed context block (same shape the engine's `systemEntries` yields). */
export interface EntryBlock {
  key: string;
  text: string;
}

export type EntryMode = "entries" | "fallback";

export interface SyncResult {
  mode: EntryMode;
  /** Texts the caller must push through the `context` hook. */
  pending: string[];
}

/** The structural subset of the V2 plugin ctx this module uses. */
export interface EntrySyncCtx {
  readonly session?: {
    readonly instructions?: {
      readonly entry?: {
        readonly put?: (input: {
          sessionID: string;
          key: string;
          value: unknown;
        }) => unknown;
        readonly remove?: (input: {
          sessionID: string;
          key: string;
        }) => unknown;
        readonly list?: (input: { sessionID: string }) => unknown;
      };
    };
  };
}

export interface EntrySync {
  sync(
    sessionID: string,
    desired: EntryBlock[],
    opts?: { keep?: string[] },
  ): Promise<SyncResult>;
  put(sessionID: string, block: EntryBlock): Promise<SyncResult>;
  /**
   * The hook-channel texts of `blocks` for a fallback session: blocks whose
   * stale entry could not be removed are dropped, except the plan (suffixed).
   */
  fallbackTexts(sessionID: string, blocks: EntryBlock[]): string[];
  /** True when the session has entries it could not remove on its fallback switch. */
  hasStale(sessionID: string): boolean;
  remove(sessionID: string, key: string): Promise<SyncResult>;
  mode(sessionID: string): EntryMode;
  removeAll(sessionID: string): Promise<void>;
  forget(sessionID: string): void;
}

export const ENTRY_KEY_PREFIX = "sentinal-";
export const ENTRY_KEY_RE = /^[a-z0-9][a-z0-9._-]*$/;
export const MAX_ENTRY_VALUE_BYTES = 262_144;
export const MAX_TRACKED_SESSIONS = 256;
export const PLAN_KEY = "sentinal-plan";
export const PLAN_SUPERSEDES_SUFFIX =
  " (current — supersedes any earlier Sentinal plan entry)";

interface SessionState {
  mode: EntryMode;
  seeded: boolean;
  /** Last value known to be stored, per owned key. */
  written: Map<string, string>;
  /** Keys whose stale entry could not be removed on the fallback switch. */
  stale: Set<string>;
  chain: Promise<unknown>;
}

/** Thrown internally to abort a sync after the session vanished. */
class SessionGone extends Error {}

export function isNotFoundError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const e = err as { name?: unknown; _tag?: unknown; message?: unknown };
  return [e.name, e._tag, e.message].some(
    (v) => typeof v === "string" && v.includes("NotFound"),
  );
}

export function isValidBlock(block: EntryBlock): boolean {
  if (!block.key.startsWith(ENTRY_KEY_PREFIX) || !ENTRY_KEY_RE.test(block.key))
    return false;
  return Buffer.byteLength(JSON.stringify(block.text)) <= MAX_ENTRY_VALUE_BYTES;
}

function listedKeys(result: unknown): { key: string; value: string }[] {
  const raw = Array.isArray(result)
    ? result
    : result &&
        typeof result === "object" &&
        Array.isArray((result as { data?: unknown }).data)
      ? (result as { data: unknown[] }).data
      : [];
  const out: { key: string; value: string }[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const { key, value } = item as { key?: unknown; value?: unknown };
    if (typeof key !== "string" || !key.startsWith(ENTRY_KEY_PREFIX)) continue;
    out.push({
      key,
      value: typeof value === "string" ? value : JSON.stringify(value),
    });
  }
  return out;
}

export function createEntrySync(ctx: EntrySyncCtx): EntrySync {
  const api = ctx.session?.instructions?.entry;
  const available =
    typeof api?.put === "function" &&
    typeof api?.remove === "function" &&
    typeof api?.list === "function";
  const sessions = new Map<string, SessionState>();
  let logged = false;

  const logOnce = (message: string): void => {
    if (logged) return;
    logged = true;
    debugLog(`[entries] ${message}`);
  };

  // Fallback is sticky: an evicted fallback session keeps its mode and stale
  // keys here (rare, small), so it never silently returns to entries mode.
  const evictedFallback = new Map<string, Set<string>>();

  const stateOf = (sessionID: string): SessionState => {
    let s = sessions.get(sessionID);
    if (s) {
      sessions.delete(sessionID); // LRU: re-insert as newest
    } else {
      const stale = evictedFallback.get(sessionID);
      evictedFallback.delete(sessionID);
      s = {
        mode: stale || !available ? "fallback" : "entries",
        seeded: false,
        written: new Map(),
        stale: stale ?? new Set(),
        chain: Promise.resolve(),
      };
    }
    sessions.set(sessionID, s);
    while (sessions.size > MAX_TRACKED_SESSIONS) {
      const oldest = sessions.keys().next().value;
      if (oldest === undefined) break;
      const evicted = sessions.get(oldest);
      sessions.delete(oldest);
      if (evicted?.mode === "fallback" && available) {
        evictedFallback.set(oldest, evicted.stale);
        while (evictedFallback.size > MAX_TRACKED_SESSIONS) {
          const o = evictedFallback.keys().next().value;
          if (o === undefined) break;
          evictedFallback.delete(o);
        }
      }
    }
    return s;
  };

  /** Run `fn` after every earlier operation of this session (never rejects). */
  const serialize = <T>(s: SessionState, fn: () => Promise<T>): Promise<T> => {
    const next = s.chain.then(fn, fn);
    s.chain = next.catch(() => undefined);
    return next;
  };

  const fallbackTexts = (
    s: Pick<SessionState, "stale">,
    blocks: EntryBlock[],
  ): string[] => {
    const out: string[] = [];
    for (const b of blocks) {
      if (!s.stale.has(b.key)) out.push(b.text);
      else if (b.key === PLAN_KEY) out.push(b.text + PLAN_SUPERSEDES_SUFFIX);
    }
    return out;
  };

  /** Call the API; NotFound → SessionGone, anything else rethrown. */
  const call = async (fn: () => unknown): Promise<unknown> => {
    try {
      return await fn();
    } catch (err) {
      if (isNotFoundError(err)) throw new SessionGone();
      throw err;
    }
  };

  const switchToFallback = async (
    sessionID: string,
    s: SessionState,
    why: string,
  ): Promise<void> => {
    s.mode = "fallback";
    for (const key of [...s.written.keys()]) {
      try {
        await api!.remove!({ sessionID, key });
      } catch (err) {
        if (!isNotFoundError(err)) s.stale.add(key);
      }
    }
    s.written.clear();
    const staleNote = s.stale.size
      ? `; could not remove ${[...s.stale].join(", ")}`
      : "";
    logOnce(
      `session ${sessionID} falls back to the context hook: ${why}${staleNote}`,
    );
  };

  const seed = async (sessionID: string, s: SessionState): Promise<void> => {
    if (s.seeded) return;
    const listed = await call(() => api!.list!({ sessionID }));
    for (const { key, value } of listedKeys(listed)) s.written.set(key, value);
    s.seeded = true;
  };

  /** Shared driver: validate, seed, apply; maps errors to fallback / forget. */
  const run = (
    sessionID: string,
    blocks: EntryBlock[],
    apply: (s: SessionState) => Promise<void>,
  ): Promise<SyncResult> => {
    const s = stateOf(sessionID);
    if (!available)
      return Promise.resolve({
        mode: "fallback",
        pending: blocks.map((b) => b.text),
      });
    return serialize(s, async (): Promise<SyncResult> => {
      if (s.mode === "fallback")
        return { mode: "fallback", pending: fallbackTexts(s, blocks) };
      const invalid = blocks.find((b) => !isValidBlock(b));
      try {
        if (invalid) {
          await switchToFallback(
            sessionID,
            s,
            `invalid key or oversize value (${invalid.key})`,
          );
        } else {
          await seed(sessionID, s);
          await apply(s);
          return { mode: "entries", pending: [] };
        }
      } catch (err) {
        if (err instanceof SessionGone) {
          if (sessions.get(sessionID) === s) sessions.delete(sessionID);
          return { mode: "entries", pending: [] };
        }
        await switchToFallback(sessionID, s, errorMessage(err));
      }
      return { mode: "fallback", pending: fallbackTexts(s, blocks) };
    });
  };

  const putOne = async (
    sessionID: string,
    s: SessionState,
    b: EntryBlock,
  ): Promise<void> => {
    if (s.written.get(b.key) === b.text) return;
    await call(() => api!.put!({ sessionID, key: b.key, value: b.text }));
    s.written.set(b.key, b.text);
  };

  const removeOne = async (
    sessionID: string,
    s: SessionState,
    key: string,
  ): Promise<void> => {
    if (!s.written.has(key)) return;
    await call(() => api!.remove!({ sessionID, key }));
    s.written.delete(key);
  };

  return {
    sync(sessionID, desired, opts) {
      return run(sessionID, desired, async (s) => {
        for (const b of desired) await putOne(sessionID, s, b);
        const wanted = new Set([
          ...desired.map((b) => b.key),
          ...(opts?.keep ?? []),
        ]);
        for (const key of [...s.written.keys()]) {
          if (!wanted.has(key)) await removeOne(sessionID, s, key);
        }
      });
    },

    put(sessionID, block) {
      return run(sessionID, [block], (s) => putOne(sessionID, s, block));
    },

    async remove(sessionID, key) {
      const r = await run(sessionID, [], (s) => removeOne(sessionID, s, key));
      return { mode: r.mode, pending: [] };
    },

    fallbackTexts(sessionID, blocks) {
      const s = sessions.get(sessionID);
      const stale = s?.stale ?? evictedFallback.get(sessionID);
      if (!stale) return blocks.map((b) => b.text);
      return fallbackTexts({ stale }, blocks);
    },

    hasStale(sessionID) {
      const stale =
        sessions.get(sessionID)?.stale ?? evictedFallback.get(sessionID);
      return !!stale && stale.size > 0;
    },

    mode(sessionID) {
      if (!available) return "fallback";
      const s = sessions.get(sessionID);
      if (s) return s.mode;
      return evictedFallback.has(sessionID) ? "fallback" : "entries";
    },

    removeAll(sessionID) {
      const s = sessions.get(sessionID);
      if (!s || !available) return Promise.resolve();
      return serialize(s, async () => {
        for (const key of [...s.written.keys()]) {
          try {
            await api!.remove!({ sessionID, key });
          } catch (err) {
            debugLog(
              `[entries] removeAll ${sessionID} ${key}: ${errorMessage(err)}`,
            );
          }
          s.written.delete(key);
        }
      }).catch(() => undefined);
    },

    forget(sessionID) {
      sessions.delete(sessionID);
      evictedFallback.delete(sessionID);
    },
  };
}
