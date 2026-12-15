import { describe, it, expect } from "bun:test";
import {
  SessionRegistry,
  createInstanceState,
  createSessionState,
  DEFAULT_MAX_SESSIONS,
  MAX_SEEN_FAILURE_PARTS,
  rememberFailurePart,
} from "./state.js";

describe("createSessionState", () => {
  it("starts empty", () => {
    const s = createSessionState("s1");
    expect(s.sessionID).toBe("s1");
    expect(s.toolCallCount).toBe(0);
    expect(s.notificationDigest).toBeNull();
    expect(s.seenFailureParts.size).toBe(0);
    expect(s.touchedProjects.size).toBe(0);
    expect(s.isSubagent).toBe(false);
    expect(s.nudge).toEqual({ fingerprint: null, count: 0 });
    expect(s.eventBuffer.size).toBe(0);
    expect(s.foreignContext.systemBlocks()).toEqual([]);
  });

  it("gives every session its own containers", () => {
    const a = createSessionState("a");
    const b = createSessionState("b");
    a.touchedProjects.add("/x");
    a.seenFailureParts.add("prt_1");
    expect(b.touchedProjects.size).toBe(0);
    expect(b.seenFailureParts.size).toBe(0);
    expect(a.eventBuffer).not.toBe(b.eventBuffer);
    expect(a.foreignContext).not.toBe(b.foreignContext);
  });
});

describe("SessionRegistry", () => {
  it("get() creates once and returns the same state afterwards", () => {
    const r = new SessionRegistry();
    const s = r.get("s1");
    s.toolCallCount = 3;
    expect(r.get("s1")).toBe(s);
    expect(r.get("s1").toolCallCount).toBe(3);
    expect(r.size).toBe(1);
  });

  it("peek() never creates", () => {
    const r = new SessionRegistry();
    expect(r.peek("nope")).toBeUndefined();
    expect(r.has("nope")).toBe(false);
    expect(r.size).toBe(0);
  });

  it("defaults to a bound of 64", () => {
    expect(DEFAULT_MAX_SESSIONS).toBe(64);
    expect(new SessionRegistry().max).toBe(64);
  });

  it("rejects a non-positive bound", () => {
    expect(() => new SessionRegistry({ max: 0 })).toThrow();
  });

  it("evicts the least recently touched session beyond its bound", () => {
    const r = new SessionRegistry({ max: 3 });
    r.get("a");
    r.get("b");
    r.get("c");
    r.get("d");
    expect(r.size).toBe(3);
    expect(r.has("a")).toBe(false);
    expect(r.ids()).toEqual(["b", "c", "d"]);
  });

  it("never evicts the most recently touched session", () => {
    const r = new SessionRegistry({ max: 3 });
    r.get("a");
    r.get("b");
    r.get("c");
    r.get("a"); // touch: a becomes most recent, b is now the oldest
    r.get("d");
    expect(r.has("a")).toBe(true);
    expect(r.has("b")).toBe(false);
    expect(r.ids()).toEqual(["c", "a", "d"]);
    // A bound of 1 keeps exactly the newest.
    const one = new SessionRegistry({ max: 1 });
    one.get("x");
    one.get("y");
    expect(one.ids()).toEqual(["y"]);
  });

  it("peek() does not change recency", () => {
    const r = new SessionRegistry({ max: 2 });
    r.get("a");
    r.get("b");
    r.peek("a");
    r.get("c");
    expect(r.has("a")).toBe(false);
  });

  it("reports evictions to onEvict", () => {
    const evicted: string[] = [];
    const r = new SessionRegistry({
      max: 1,
      onEvict: (s) => evicted.push(s.sessionID),
    });
    r.get("a");
    r.get("b");
    expect(evicted).toEqual(["a"]);
  });

  it("delete() removes a session", () => {
    const r = new SessionRegistry();
    r.get("a");
    expect(r.delete("a")).toBe(true);
    expect(r.delete("a")).toBe(false);
    expect(r.has("a")).toBe(false);
  });

  it("rename() moves state to the new id and marks it most recent", () => {
    const r = new SessionRegistry({ max: 2 });
    const eager = r.get("opencode-1");
    eager.toolCallCount = 7;
    eager.touchedProjects.add("/foreign");
    r.get("other");
    const moved = r.rename("opencode-1", "ses_real");
    expect(moved).toBe(eager);
    expect(moved?.sessionID).toBe("ses_real");
    expect(r.has("opencode-1")).toBe(false);
    expect(r.get("ses_real").toolCallCount).toBe(7);
    expect(r.ids()).toEqual(["other", "ses_real"]);
  });

  it("rename() of an unknown id returns undefined and creates nothing", () => {
    const r = new SessionRegistry();
    expect(r.rename("x", "y")).toBeUndefined();
    expect(r.size).toBe(0);
  });

  it("rename() onto an existing id keeps the existing target state", () => {
    const r = new SessionRegistry();
    r.get("from").toolCallCount = 1;
    const target = r.get("to");
    target.toolCallCount = 9;
    const res = r.rename("from", "to");
    expect(res).toBe(target);
    expect(r.has("from")).toBe(false);
    expect(r.get("to").toolCallCount).toBe(9);
  });

  it("rename() to the same id is a touch", () => {
    const r = new SessionRegistry();
    const s = r.get("a");
    expect(r.rename("a", "a")).toBe(s);
    expect(r.size).toBe(1);
  });
});

describe("rememberFailurePart", () => {
  it("returns false for a part already seen, true for a new one", () => {
    const s = createSessionState("s");
    expect(rememberFailurePart(s, "prt_1")).toBe(true);
    expect(rememberFailurePart(s, "prt_1")).toBe(false);
  });

  it("bounds the set, evicting the oldest id", () => {
    const s = createSessionState("s");
    for (let i = 0; i <= MAX_SEEN_FAILURE_PARTS; i++)
      rememberFailurePart(s, `prt_${i}`);
    expect(s.seenFailureParts.size).toBe(MAX_SEEN_FAILURE_PARTS);
    expect(s.seenFailureParts.has("prt_0")).toBe(false);
    expect(s.seenFailureParts.has(`prt_${MAX_SEEN_FAILURE_PARTS}`)).toBe(true);
  });
});

describe("createInstanceState", () => {
  it("starts not draining", () => {
    expect(createInstanceState()).toEqual({ draining: false });
  });
});
