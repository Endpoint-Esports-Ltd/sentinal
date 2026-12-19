import { describe, it, expect } from "bun:test";
import { LsnTracker, compareLsn } from "./lsn.js";

describe("compareLsn", () => {
  it("should compare X/Y positions numerically, not as strings", () => {
    expect(compareLsn("0/A", "0/9")).toBeGreaterThan(0);
    expect(compareLsn("1/0", "0/FFFFFFFF")).toBeGreaterThan(0);
    expect(compareLsn("0/16B3748", "0/16B3748")).toBe(0);
    expect(compareLsn("bogus", "0/1")).toBeLessThan(0);
  });
});

describe("LsnTracker", () => {
  it("should keep the highest LSN seen and ignore malformed values", () => {
    const t = new LsnTracker();
    expect(t.min()).toBeNull();
    t.see("0/10");
    t.see("0/9");
    t.see("not-an-lsn");
    t.see(null);
    expect(t.min()).toBe("0/10");
    t.see("1/0");
    expect(t.min()).toBe("1/0");
  });
});
