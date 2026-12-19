import { afterEach, describe, expect, it } from "bun:test";
import { estimateTokens, packToBudget } from "./budget.js";

const saved = process.env.SENTINAL_BYTES_PER_TOKEN;
afterEach(() => {
  if (saved === undefined) delete process.env.SENTINAL_BYTES_PER_TOKEN;
  else process.env.SENTINAL_BYTES_PER_TOKEN = saved;
});

describe("estimateTokens", () => {
  it("counts UTF-8 bytes / 3 by default, rounded up", () => {
    delete process.env.SENTINAL_BYTES_PER_TOKEN;
    expect(estimateTokens("abcdef")).toBe(2);
    expect(estimateTokens("abcdefg")).toBe(3);
    expect(estimateTokens("é")).toBe(1); // 2 bytes
    expect(estimateTokens("")).toBe(0);
  });

  it("honours SENTINAL_BYTES_PER_TOKEN and an explicit option", () => {
    process.env.SENTINAL_BYTES_PER_TOKEN = "4";
    expect(estimateTokens("abcdefgh")).toBe(2);
    expect(estimateTokens("abcdefgh", { bytesPerToken: 1 })).toBe(8);
    process.env.SENTINAL_BYTES_PER_TOKEN = "junk";
    expect(estimateTokens("abcdef")).toBe(2);
  });
});

describe("packToBudget", () => {
  const items = [
    { id: 1, text: "x".repeat(30) }, // 10 tokens
    { id: 2, text: "x".repeat(60) }, // 20 tokens
    { id: 3, text: "x".repeat(15) }, // 5 tokens
  ];

  it("keeps order and skips items that don't fit", () => {
    const out = packToBudget(items, 16, { bytesPerToken: 3 });
    expect(out.items.map((i) => i.id)).toEqual([1, 3]);
    expect(out.usedTokens).toBe(15);
    expect(out.skipped).toBe(1);
  });

  it("never exceeds the budget", () => {
    for (const budget of [0, 4, 5, 10, 34, 35, 100]) {
      const out = packToBudget(items, budget, { bytesPerToken: 3 });
      expect(out.usedTokens).toBeLessThanOrEqual(budget);
    }
  });

  it("can stop at a maximum item count", () => {
    expect(
      packToBudget(items, 100, { bytesPerToken: 3, maxItems: 1 }).items,
    ).toHaveLength(1);
  });
});
