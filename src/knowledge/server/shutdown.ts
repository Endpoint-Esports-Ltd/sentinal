/**
 * Process exit after `stop()` (Phase 4 Task 15 load finding): exit 0 when
 * it resolves, 1 when it rejects — and 1 when it has not settled within
 * `DRAIN_MS + STOP_GRACE_MS`. Exiting while ONNX is mid-inference is
 * unsafe (Phase 2 spike), so the normal path still waits for `stop()`; the
 * deadline only fires when something under it never settles (seen on a
 * `--role all` replica under load: the process otherwise stays up forever).
 */
export const STOP_GRACE_MS = 15_000;

export interface StopDeps {
  exit(code: number): void;
  log(level: "info" | "warn" | "error", msg: string, fields?: object): void;
  setTimer?(fn: () => void, ms: number): ReturnType<typeof setTimeout>;
  clearTimer?(t: ReturnType<typeof setTimeout>): void;
}

export async function stopWithDeadline(
  stop: () => Promise<void>,
  drainMs: number,
  deps: StopDeps,
): Promise<void> {
  const setTimer = deps.setTimer ?? setTimeout;
  const clearTimer = deps.clearTimer ?? clearTimeout;
  const deadlineMs = drainMs + STOP_GRACE_MS;
  const timer = setTimer(() => {
    deps.log("error", "stop did not finish before the deadline; forcing exit", {
      deadlineMs,
    });
    deps.exit(1);
  }, deadlineMs);
  try {
    await stop();
    clearTimer(timer);
    deps.exit(0);
  } catch (e) {
    clearTimer(timer);
    deps.log("error", "shutdown failed", { error: String(e) });
    deps.exit(1);
  }
}

export interface ShutdownOptions {
  stop: () => Promise<void>;
  drainMs: number;
  log: StopDeps["log"];
  exit?: (code: number) => void;
  on?: (signal: "SIGTERM" | "SIGINT", fn: () => void) => void;
}

/** SIGTERM/SIGINT → one `stopWithDeadline`; later signals are ignored. */
export function installShutdown(o: ShutdownOptions): void {
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const on = o.on ?? ((sig, fn) => void process.on(sig, fn));
  let closing = false;
  const shutdown = (signal: string) => {
    if (closing) return;
    closing = true;
    o.log("info", "shutting down", { signal });
    void stopWithDeadline(o.stop, o.drainMs, { exit, log: o.log });
  };
  on("SIGTERM", () => shutdown("SIGTERM"));
  on("SIGINT", () => shutdown("SIGINT"));
}
