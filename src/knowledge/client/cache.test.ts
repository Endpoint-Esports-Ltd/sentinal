import { describe, it, expect, afterEach } from "bun:test";
import { MemoryStore } from "../../memory/store.js";
import { ReadCache, contextKey } from "./cache.js";

const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
});

function cache(now = () => 1000) {
  const s = new MemoryStore(":memory:");
  stores.push(s);
  return new ReadCache(s.getRawDb(), now);
}

const row = (id: number, over: Record<string, unknown> = {}) => ({
  id,
  uid: `u${id}`,
  type: "decision" as const,
  title: `title ${id}`,
  author: "alice",
  visibility: "team" as const,
  timestamp: id,
  filePaths: [],
  ...over,
});

describe("ReadCache", () => {
  it("should store and return a context body with its etag", () => {
    const c = cache();
    const key = contextKey("sc", "pid", { query: "q" });
    expect(c.getContext(key)).toBeNull();
    c.putContext(key, "sc", "pid", 'W/"e1"', { text: "x", items: [] });
    expect(c.getContext(key)).toMatchObject({
      etag: 'W/"e1"',
      body: { text: "x", items: [] },
    });
  });

  it("should key contexts by scope, project and inputs", () => {
    expect(contextKey("a", "p", { q: 1 })).not.toBe(
      contextKey("b", "p", { q: 1 }),
    );
    expect(contextKey("a", "p", { q: 1 })).not.toBe(
      contextKey("a", "p", { q: 2 }),
    );
    expect(contextKey("a", "p", { q: 1 })).toBe(contextKey("a", "p", { q: 1 }));
  });

  it("should cache rows and search them by keyword within one scope only", () => {
    const c = cache();
    c.putRows("alice-scope", "pid", [
      row(1, { title: "sqlite vec loader" }),
      row(2, { title: "unrelated", visibility: "private" }),
    ]);
    c.putRows("bob-scope", "pid", [row(3, { title: "sqlite for bob" })]);
    expect(
      c.keywordSearch("alice-scope", "pid", "SQLite", 10).map((r) => r.id),
    ).toEqual([1]);
    expect(
      c.keywordSearch("bob-scope", "pid", "sqlite", 10).map((r) => r.id),
    ).toEqual([3]);
    expect(c.keywordSearch("carol-scope", "pid", "sqlite", 10)).toEqual([]);
  });

  it("should keep full content from a get and not lose it on a later index put", () => {
    const c = cache();
    c.putRows("sc", "pid", [{ ...row(1), content: "full text" }]);
    c.putRows("sc", "pid", [row(1, { title: "renamed" })]);
    expect(c.getRow("sc", 1)).toMatchObject({
      title: "renamed",
      content: "full text",
    });
    expect(c.keywordSearch("sc", "pid", "full", 5).map((r) => r.id)).toEqual([
      1,
    ]);
  });

  it("should delete a cached row", () => {
    const c = cache();
    c.putRows("sc", "pid", [row(1)]);
    c.deleteRow("sc", 1);
    expect(c.getRow("sc", 1)).toBeNull();
  });
});
