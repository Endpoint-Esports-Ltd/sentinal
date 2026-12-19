import { describe, expect, it } from "bun:test";
import { createRateLimits, createTokenBucket } from "./rate-limit.js";

describe("createTokenBucket", () => {
  it("should allow perMinute calls, then name the wait in seconds", () => {
    const b = createTokenBucket(2);
    expect(b.take("k", 0)).toBe(0);
    expect(b.take("k", 0)).toBe(0);
    expect(b.take("k", 0)).toBe(30);
    expect(b.take("other", 0)).toBe(0);
    expect(b.take("k", 30_000)).toBe(0);
  });

  it("should peek without consuming", () => {
    const b = createTokenBucket(1);
    expect(b.peek("k", 0)).toBe(0);
    expect(b.take("k", 0)).toBe(0);
    expect(b.peek("k", 0)).toBe(60);
    expect(b.has("k")).toBe(true);
    expect(b.has("nobody")).toBe(false);
  });

  it("should never grow beyond maxBuckets", () => {
    const b = createTokenBucket(1, 3);
    for (let i = 0; i < 10; i++) b.take(`k${i}`, 0);
    expect(b.size()).toBeLessThanOrEqual(3);
  });
});

describe("createRateLimits", () => {
  it("should limit per tenant|subject", () => {
    const r = createRateLimits({ ratePerMin: 1, authFailPerMin: 5 });
    expect(r.principal("t1", "alice", 0)).toBe(0);
    expect(r.principal("t1", "alice", 0)).toBeGreaterThan(0);
    expect(r.principal("t1", "bob", 0)).toBe(0);
    expect(r.principal("t2", "alice", 0)).toBe(0);
  });

  it("should not confuse a tenant|subject split", () => {
    const r = createRateLimits({ ratePerMin: 1, authFailPerMin: 5 });
    expect(r.principal("a|b", "c", 0)).toBe(0);
    expect(r.principal("a", "b|c", 0)).toBe(0);
  });

  it("should block an address only after its failures empty the bucket", () => {
    const r = createRateLimits({ ratePerMin: 100, authFailPerMin: 2 });
    expect(r.authBlocked("1.2.3.4", 0)).toBe(0);
    r.authFailed("1.2.3.4", 0);
    expect(r.authBlocked("1.2.3.4", 0)).toBe(0);
    r.authFailed("1.2.3.4", 0);
    expect(r.authBlocked("1.2.3.4", 0)).toBeGreaterThan(0);
    expect(r.authBlocked("5.6.7.8", 0)).toBe(0);
    expect(r.authBlocked("1.2.3.4", 60_000)).toBe(0);
  });

  it("should be off at 0", () => {
    const r = createRateLimits({ ratePerMin: 0, authFailPerMin: 0 });
    for (let i = 0; i < 5; i++) {
      expect(r.principal("t", "s", 0)).toBe(0);
      r.authFailed("a", 0);
    }
    expect(r.authBlocked("a", 0)).toBe(0);
  });
});
