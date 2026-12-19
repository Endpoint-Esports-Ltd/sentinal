import { describe, expect, it } from "bun:test";
import {
  createResultCache,
  resultCacheKey,
  type ResultCacheKeyInput,
} from "./cache.js";

const base: ResultCacheKeyInput = {
  tenantId: "t1",
  subject: "alice",
  projectId: "pid1_x",
  generation: 3,
  query: "Slot  Pool",
  mode: "m1",
  limit: 10,
};

describe("resultCacheKey", () => {
  it("should normalize query whitespace and case, and list order", () => {
    expect(resultCacheKey(base)).toBe(
      resultCacheKey({ ...base, query: " slot pool " }),
    );
    expect(
      resultCacheKey({ ...base, types: ["fix", "error"], files: ["b", "a"] }),
    ).toBe(
      resultCacheKey({ ...base, types: ["error", "fix"], files: ["a", "b"] }),
    );
  });

  it("should differ for every isolating field", () => {
    const k = resultCacheKey(base);
    const variants: Partial<ResultCacheKeyInput>[] = [
      { tenantId: "t2" },
      { subject: "bob" },
      { projectId: "pid1_y" },
      { generation: 4 },
      { query: "slot" },
      { mode: "fts" },
      { limit: 5 },
      { types: ["fix"] },
      { author: "bob" },
      { files: ["a"] },
      { includeInvalid: true },
    ];
    const keys = variants.map((v) => resultCacheKey({ ...base, ...v }));
    expect(new Set([k, ...keys]).size).toBe(variants.length + 1);
  });

  it("should not be confused by separator characters in values", () => {
    expect(resultCacheKey({ ...base, subject: "a|b", query: "c" })).not.toBe(
      resultCacheKey({ ...base, subject: "a", query: "b|c" }),
    );
  });
});

describe("createResultCache", () => {
  it("should evict the least recently used entry", () => {
    const c = createResultCache<number>({ max: 2, ttlMs: 1000 });
    c.set("a", 1);
    c.set("b", 2);
    expect(c.get("a")).toBe(1); // a is now most recent
    c.set("c", 3);
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe(1);
    expect(c.get("c")).toBe(3);
  });

  it("should expire entries after the TTL", () => {
    let now = 0;
    const c = createResultCache<number>({
      max: 10,
      ttlMs: 100,
      now: () => now,
    });
    c.set("a", 1);
    now = 99;
    expect(c.get("a")).toBe(1);
    now = 100;
    expect(c.get("a")).toBeUndefined();
  });

  it("should count hits and misses, and disable at max 0", () => {
    const c = createResultCache<number>({ max: 10, ttlMs: 100 });
    c.get("x");
    c.set("x", 1);
    c.get("x");
    expect(c.stats()).toEqual({ hits: 1, misses: 1, size: 1 });
    const off = createResultCache<number>({ max: 0, ttlMs: 100 });
    off.set("x", 1);
    expect(off.get("x")).toBeUndefined();
  });
});
