/**
 * Background sync orchestration of the knowledge client (Phase 6), kept out
 * of `index.ts` for length:
 *
 * - a `SpecStore` plan sync (`onSpecSynced`) schedules a spec pass for that
 *   project, debounced per project (a `/spec` run syncs a plan many times);
 * - `tick()` — the drainer interval — runs a full spec pass and every extra
 *   periodic job (notification mirror, login refresh); each job is
 *   single-flight and never throws.
 */
import { onSpecSynced } from "../../spec/sync-hooks.js";

export interface SyncLoopDeps {
  /** One spec pass: every routed project, or only `projectKey`. */
  specPass(projectKey?: string): Promise<{ synced: number; pending: number }>;
  /** Extra periodic jobs run by `tick()`. */
  ticks?: Array<() => Promise<unknown>>;
  track(p: Promise<unknown>): void;
  debounceMs?: number;
}

export interface SyncLoop {
  start(): void;
  stop(): void;
  tick(): Promise<void>;
}

export function createSyncLoop(d: SyncLoopDeps): SyncLoop {
  const debounce = d.debounceMs ?? 500;
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  let off: (() => void) | null = null;
  let ticking: Promise<void> | null = null;

  const safe = (p: () => Promise<unknown>) =>
    p().then(
      () => undefined,
      () => undefined,
    );

  return {
    start() {
      if (off) return;
      off = onSpecSynced((e) => {
        const prev = timers.get(e.projectPath);
        if (prev) clearTimeout(prev);
        const t = setTimeout(() => {
          timers.delete(e.projectPath);
          d.track(safe(() => d.specPass(e.projectPath)));
        }, debounce);
        t.unref?.();
        timers.set(e.projectPath, t);
      });
    },
    stop() {
      off?.();
      off = null;
      for (const t of timers.values()) clearTimeout(t);
      timers.clear();
    },
    tick() {
      if (!ticking) {
        ticking = Promise.all([
          safe(() => d.specPass()),
          ...(d.ticks ?? []).map((job) => safe(job)),
        ]).then(
          () => {
            ticking = null;
          },
          () => {
            ticking = null;
          },
        );
      }
      return ticking;
    },
  };
}
