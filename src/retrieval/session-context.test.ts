import { describe, expect, it } from "bun:test";
import { buildSessionContext, renderContextIndex } from "./session-context.js";
import type { ContextItem } from "./session-context.js";

const DAY = 86_400_000;
const NOW = 100 * DAY;
const item = (id: number, o: Partial<ContextItem> = {}): ContextItem => ({
  id,
  type: "decision",
  title: `Title ${id}`,
  timestamp: NOW - DAY,
  ...o,
});

describe("buildSessionContext", () => {
  it("fuses the four lists, dedupes and puts core first", () => {
    const out = buildSessionContext(
      {
        core: [item(1)],
        recent: [item(2), item(3)],
        hybrid: [item(3), item(4)],
        entityHits: [item(4), item(3)],
      },
      1000,
    );
    const ids = out.items.map((i) => i.id);
    expect(ids[0]).toBe(1);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids.sort()).toEqual([1, 2, 3, 4]);
    // 3 appears in three lists and ranks above 2 (one list)
    const order = out.items.map((i) => i.id);
    expect(order.indexOf(3)).toBeLessThan(order.indexOf(2));
  });

  it("accepts the contract's number budget and an options object", () => {
    const lists = {
      core: [],
      recent: [item(1), item(2)],
      hybrid: [],
      entityHits: [],
    };
    expect(buildSessionContext(lists, 1000).items).toHaveLength(2);
    expect(
      buildSessionContext(lists, { budgetTokens: 1000, maxItems: 1 }).items,
    ).toHaveLength(1);
  });

  it("packs by rendered line cost and stays within budget", () => {
    const many = Array.from({ length: 50 }, (_, i) =>
      item(i + 1, { title: "a fairly long title ".repeat(3) }),
    );
    const out = buildSessionContext(
      { core: [], recent: many, hybrid: [], entityHits: [] },
      { budgetTokens: 200, bytesPerToken: 3 },
    );
    expect(out.usedTokens).toBeLessThanOrEqual(200);
    expect(out.items.length).toBeGreaterThan(0);
    expect(out.items.length).toBeLessThan(50);
  });

  it("diversifies with MMR only when asked and vectors are present", () => {
    const vec = (x: number, y: number) => Float32Array.from([x, y]);
    const lists = {
      core: [],
      recent: [],
      hybrid: [item(1), item(2), item(3)],
      entityHits: [],
    };
    const vectors = new Map([
      [1, vec(1, 0)],
      [2, vec(1, 0)],
      [3, vec(0, 1)],
    ]);
    const plain = buildSessionContext(lists, {
      budgetTokens: 1000,
      maxItems: 2,
    });
    expect(plain.items.map((i) => i.id)).toEqual([1, 2]);
    const diverse = buildSessionContext(lists, {
      budgetTokens: 1000,
      maxItems: 2,
      diversify: true,
      lambda: 0.5,
      vectors,
    });
    expect(diverse.items.map((i) => i.id)).toEqual([1, 3]);
  });
});

describe("renderContextIndex", () => {
  it("renders one line per item with its id and a memory_get hint", () => {
    const text = renderContextIndex(
      [
        item(12, { type: "fix", title: "Socket retry", author: "alice" }),
        item(7, { title: "Line\nbreak" }),
      ],
      { now: NOW },
    );
    const lines = text.split("\n");
    expect(lines[0]).toContain("memory_get");
    expect(lines).toContain("#12 [fix] Socket retry (1d ago, alice)");
    expect(lines).toContain("#7 [decision] Line break (1d ago)");
  });

  it("renders nothing for no items", () => {
    expect(renderContextIndex([])).toBe("");
  });
});
