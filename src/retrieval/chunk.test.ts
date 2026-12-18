import { describe, expect, it } from "bun:test";
import { chunkByTokens } from "./chunk.js";

const vocab: string[] = [];
const tokenizer = {
  encode: (t: string) =>
    t
      .split(/\s+/)
      .filter(Boolean)
      .map((w) => {
        const i = vocab.indexOf(w);
        if (i >= 0) return i;
        vocab.push(w);
        return vocab.length - 1;
      }),
  decode: (ids: number[]) => ids.map((i) => vocab[i]).join(" "),
};
const words = (n: number, p = "w") =>
  Array.from({ length: n }, (_, i) => `${p}${i}`).join(" ");

describe("chunkByTokens", () => {
  it("returns short text unchanged as one chunk (no decode round-trip)", () => {
    const text = "Keep   this\nexact";
    expect(chunkByTokens(text, tokenizer, { maxTokens: 10 })).toEqual([text]);
  });

  it("splits long text into windows of maxTokens", () => {
    const chunks = chunkByTokens(words(25), tokenizer, { maxTokens: 10 });
    expect(chunks).toHaveLength(3);
    expect(chunks[0]).toBe(words(10));
    expect(chunks[2]!.split(" ")).toHaveLength(5);
  });

  it("caps at maxChunks", () => {
    expect(
      chunkByTokens(words(100), tokenizer, { maxTokens: 10, maxChunks: 4 }),
    ).toHaveLength(4);
  });

  it("supports overlap between windows", () => {
    const chunks = chunkByTokens(words(20, "o"), tokenizer, {
      maxTokens: 10,
      overlap: 2,
    });
    expect(chunks[1]!.startsWith("o8 o9")).toBe(true);
  });

  it("rejects a non-positive window", () => {
    expect(() => chunkByTokens("a", tokenizer, { maxTokens: 0 })).toThrow();
  });
});
