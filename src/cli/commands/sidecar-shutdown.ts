/**
 * SIGTERM/SIGINT handler of the foreground sidecar (Phase 6, Task 13 —
 * Phase 5 carry-over): a bounded knowledge outbox flush (≤ `flushMs`,
 * default `SHUTDOWN_FLUSH_MS`) before the store closes, then exit 0. A
 * second signal during the flush exits immediately (130) — the queued rows
 * stay in the outbox for the next start.
 */
import {
  flushBeforeStop,
  SHUTDOWN_FLUSH_MS,
} from "../../sidecar/knowledge-context.js";
import type { SidecarContext } from "../../sidecar/server.js";

export interface SignalShutdownDeps {
  /** Dashboard + server stop; called exactly once, after the flush. */
  stop: () => void;
  exit: (code: number) => void;
  log: (line: string) => void;
  flushMs?: number;
}

export function createSignalShutdown(
  ctx: SidecarContext,
  deps: SignalShutdownDeps,
): () => Promise<void> {
  let inProgress = false;
  return async () => {
    if (inProgress) {
      deps.log("sidecar: second signal during shutdown flush — exiting now");
      deps.exit(130);
      return;
    }
    inProgress = true;
    deps.log("sidecar: shutting down: signal");
    await flushBeforeStop(ctx, deps.stop, deps.flushMs ?? SHUTDOWN_FLUSH_MS);
    deps.exit(0);
  };
}
