/**
 * When the knowledge client mirrors server notifications (Phase 6): on
 * demand for one project (session start — memoized for a minute per
 * project), and on the drainer tick for every routed project at most every
 * five minutes. Never throws.
 */
import type { NotifyRoute } from "./notify-sync.js";

export interface NotifierDeps {
  route(projectKey: string): Promise<NotifyRoute | null>;
  sync(r: NotifyRoute, opts: { timeoutMs?: number }): Promise<unknown>;
  /** Every routed project key. */
  keys(): string[];
  now?: () => number;
  memoMs?: number;
  intervalMs?: number;
}

export interface Notifier {
  sync(projectKey: string, opts?: { timeoutMs?: number }): Promise<void>;
  tick(): Promise<void>;
}

export function createNotifier(d: NotifierDeps): Notifier {
  const now = d.now ?? Date.now;
  const memoMs = d.memoMs ?? 60_000;
  const intervalMs = d.intervalMs ?? 5 * 60_000;
  const last = new Map<string, number>();
  let lastTick = Number.NEGATIVE_INFINITY;

  async function sync(key: string, opts: { timeoutMs?: number } = {}) {
    const at = last.get(key);
    if (at !== undefined && now() - at < memoMs) return;
    last.set(key, now());
    try {
      const r = await d.route(key);
      if (r) await d.sync(r, opts);
    } catch {
      /* best-effort */
    }
  }

  return {
    sync,
    async tick() {
      if (now() - lastTick < intervalMs) return;
      lastTick = now();
      let keys: string[];
      try {
        keys = d.keys();
      } catch {
        return;
      }
      for (const k of keys) await sync(k);
    },
  };
}
