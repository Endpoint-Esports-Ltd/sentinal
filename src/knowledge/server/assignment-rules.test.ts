import { describe, expect, it } from "bun:test";
import { portableIdFromOrigin } from "../../project/portable-id.js";
import {
  evaluateRules,
  originMatches,
  verifiedOrigin,
} from "./assignment-rules.js";
import type { StoredRules } from "./storage/server-types.js";

const rules = (over: Partial<StoredRules> = {}): StoredRules => ({
  projectIds: [],
  origins: [],
  autoPromoteThreshold: null,
  ...over,
});

describe("originMatches", () => {
  it("should match `*` within one segment only", () => {
    expect(originMatches("github.com/hcd/*", "github.com/hcd/app")).toBe(true);
    expect(originMatches("github.com/hcd/*", "github.com/hcd/a/b")).toBe(false);
    expect(originMatches("github.com/hcd/*", "github.com/other/app")).toBe(
      false,
    );
    expect(originMatches("github.com/*/app", "github.com/x/app")).toBe(true);
    expect(originMatches("github.com/hcd/app-*", "github.com/hcd/app-1")).toBe(
      true,
    );
  });

  it("should treat regex metacharacters literally", () => {
    expect(originMatches("github.com/a.b/c", "github.com/aXb/c")).toBe(false);
    expect(originMatches("github.com/a.b/c", "github.com/a.b/c")).toBe(true);
  });

  it("should be case-insensitive on the display name", () => {
    expect(originMatches("github.com/hcd/*", "GitHub.com/HCD/App")).toBe(true);
  });
});

describe("verifiedOrigin", () => {
  it("should accept only a display name that derives the pid1_ id", () => {
    const origin = "github.com/hcd/app";
    const pid = portableIdFromOrigin(origin);
    expect(verifiedOrigin(pid, origin)).toBe(origin);
    expect(verifiedOrigin(pid, "github.com/hcd/other")).toBeNull();
    expect(verifiedOrigin(pid, undefined)).toBeNull();
    // Root-commit / path ids never verify an origin.
    expect(verifiedOrigin("pid1r_" + pid.slice(5), origin)).toBeNull();
    expect(verifiedOrigin("pidl_" + pid.slice(5), origin)).toBeNull();
  });
});

describe("evaluateRules", () => {
  const origin = "github.com/hcd/app";
  const pid = portableIdFromOrigin(origin);

  it("should match explicit project ids", () => {
    const m = new Map([
      ["hcd", rules({ projectIds: [pid] })],
      ["x", rules({ projectIds: ["pid1_" + "0".repeat(64)] })],
    ]);
    expect(evaluateRules(m, pid, undefined)).toEqual(["hcd"]);
  });

  it("should match a verified origin and ignore a forged one", () => {
    const m = new Map([["hcd", rules({ origins: ["github.com/hcd/*"] })]]);
    expect(evaluateRules(m, pid, origin)).toEqual(["hcd"]);
    // A random id claiming the hcd origin: ignored.
    const forged = "pid1_" + "1".repeat(64);
    expect(evaluateRules(m, forged, origin)).toEqual([]);
  });

  it("should return every matching namespace, sorted and unique", () => {
    const m = new Map([
      ["b", rules({ origins: ["github.com/hcd/*"], projectIds: [pid] })],
      ["a", rules({ projectIds: [pid] })],
    ]);
    expect(evaluateRules(m, pid, origin)).toEqual(["a", "b"]);
  });
});
