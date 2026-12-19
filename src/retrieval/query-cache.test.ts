import { describe, expect, it } from "bun:test";
import { LruCache, normalizeQueryText, queryCacheKey } from "./query-cache.js";

describe("LruCache", () => {
  it("evicts the least recently used entry", () => {
    const c = new LruCache<number>(2);
    c.set("a", 1);
    c.set("b", 2);
    expect(c.get("a")).toBe(1); // a is now most recent
    c.set("c", 3);
    expect(c.get("b")).toBeUndefined();
    expect(c.get("a")).toBe(1);
    expect(c.get("c")).toBe(3);
    expect(c.size).toBe(2);
  });

  it("a size of 0 disables caching", () => {
    const c = new LruCache<number>(0);
    c.set("a", 1);
    expect(c.get("a")).toBeUndefined();
  });
});

describe("query cache keys", () => {
  it("normalizes NFC, trims and collapses whitespace (case preserved)", () => {
    expect(normalizeQueryText("  Café   bar \n")).toBe("Café bar");
  });

  it("keys by model, dtype and normalized text", () => {
    expect(queryCacheKey("Xenova/gte-small", "q8", " a  b ")).toBe(
      "Xenova/gte-small|q8|a b",
    );
  });
});
