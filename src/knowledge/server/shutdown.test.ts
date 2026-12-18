import { describe, expect, it } from "bun:test";
import {
  STOP_GRACE_MS,
  installShutdown,
  stopWithDeadline,
} from "./shutdown.js";

function harness() {
  const exits: number[] = [];
  const logs: [string, string][] = [];
  let fire: (() => void) | null = null;
  let deadline = -1;
  let cleared = false;
  return {
    exits,
    logs,
    get deadline() {
      return deadline;
    },
    get cleared() {
      return cleared;
    },
    fireTimer: () => fire?.(),
    deps: {
      exit: (code: number) => void exits.push(code),
      log: (level: string, msg: string) => void logs.push([level, msg]),
      setTimer: (fn: () => void, ms: number) => {
        fire = fn;
        deadline = ms;
        return 1 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimer: () => void (cleared = true),
    },
  };
}

describe("stopWithDeadline", () => {
  it("should exit 0 once stop() resolves, and clear the deadline", async () => {
    const h = harness();
    await stopWithDeadline(async () => {}, 10_000, h.deps);
    expect(h.exits).toEqual([0]);
    expect(h.cleared).toBe(true);
    expect(h.deadline).toBe(10_000 + STOP_GRACE_MS);
  });

  it("should exit 1 when stop() rejects", async () => {
    const h = harness();
    await stopWithDeadline(
      async () => {
        throw new Error("pool");
      },
      10_000,
      h.deps,
    );
    expect(h.exits).toEqual([1]);
    expect(h.logs[0]![1]).toBe("shutdown failed");
  });

  it("should force exit 1 when stop() never settles", async () => {
    const h = harness();
    void stopWithDeadline(() => new Promise<void>(() => {}), 10_000, h.deps);
    await Bun.sleep(0);
    expect(h.exits).toEqual([]);
    h.fireTimer();
    expect(h.exits).toEqual([1]);
    expect(h.logs).toContainEqual([
      "error",
      "stop did not finish before the deadline; forcing exit",
    ]);
  });
});

describe("installShutdown", () => {
  it("should stop once on the first SIGTERM/SIGINT, with the deadline", async () => {
    const handlers = new Map<string, () => void>();
    const exits: number[] = [];
    const logs: string[] = [];
    let stops = 0;
    installShutdown({
      stop: async () => void stops++,
      drainMs: 5_000,
      log: (_l, msg) => void logs.push(msg),
      exit: (c) => void exits.push(c),
      on: (sig, fn) => void handlers.set(sig, fn),
    });
    expect([...handlers.keys()].sort()).toEqual(["SIGINT", "SIGTERM"]);
    handlers.get("SIGTERM")!();
    handlers.get("SIGINT")!();
    await Bun.sleep(0);
    expect(stops).toBe(1);
    expect(exits).toEqual([0]);
    expect(logs[0]).toBe("shutting down");
  });
});
