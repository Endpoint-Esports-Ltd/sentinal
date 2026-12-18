import { describe, expect, it } from "bun:test";
import { compareLsn, parseLsn, waitForLsn, type LsnSource } from "./lsn.js";

describe("parseLsn / compareLsn", () => {
  it("should parse X/Y as a 64-bit position", () => {
    expect(parseLsn("0/0")).toBe(0n);
    expect(parseLsn("16/B374D848")).toBe((0x16n << 32n) | 0xb374d848n);
    expect(parseLsn("nope")).toBeNull();
    expect(parseLsn("1/")).toBeNull();
    expect(parseLsn("1/123456789")).toBeNull();
  });

  it("should compare numerically, not lexically", () => {
    expect(compareLsn("0/9", "0/10")).toBeLessThan(0);
    expect(compareLsn("1/0", "0/FFFFFFFF")).toBeGreaterThan(0);
    expect(compareLsn("A/1", "a/1")).toBe(0);
  });
});

function source(o: {
  recovery: boolean;
  replay: (string | null)[];
}): LsnSource & { calls: number } {
  const s = {
    calls: 0,
    async inRecovery() {
      return o.recovery;
    },
    async replayLsn() {
      const v = o.replay[Math.min(s.calls, o.replay.length - 1)] ?? null;
      s.calls++;
      return v;
    },
  };
  return s;
}

describe("waitForLsn", () => {
  const fast = { timeoutMs: 50, pollMs: 1 };

  it("should be a no-op on a primary", async () => {
    const s = source({ recovery: false, replay: [] });
    expect(await waitForLsn(s, "FF/0", fast)).toBe(true);
    expect(s.calls).toBe(0);
  });

  it("should wait until the standby replayed min", async () => {
    const s = source({ recovery: true, replay: ["0/1", "0/5", "0/10"] });
    expect(await waitForLsn(s, "0/10", fast)).toBe(true);
    expect(s.calls).toBe(3);
  });

  it("should give up after the timeout", async () => {
    const s = source({ recovery: true, replay: ["0/1"] });
    expect(await waitForLsn(s, "0/10", fast)).toBe(false);
  });
});
