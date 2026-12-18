import { describe, it, expect } from "bun:test";
import { disabledClient } from "./client-api.js";

describe("disabledClient", () => {
  it("should do nothing and report nothing", async () => {
    const c = disabledClient({
      servers: [],
      associationTtlMs: 1,
      mode: "local",
      errors: [],
    });
    expect(c.enabled).toBe(false);
    expect(await c.routeFor("/p")).toBeNull();
    expect(await c.specMetrics("/p", "s")).toBeNull();
    expect(c.deadLetters()).toBeNull();
    expect(await c.flushAll(10)).toEqual({
      sent: 0,
      remaining: 0,
      deadLettered: 0,
    });
  });
});
