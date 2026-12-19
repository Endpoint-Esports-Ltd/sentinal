import { describe, it, expect } from "bun:test";
import { PassThrough } from "node:stream";
import { createAsk } from "./prompt.js";

function io(answer: string) {
  const input = new PassThrough();
  const output = new PassThrough();
  let shown = "";
  output.on("data", (d) => (shown += String(d)));
  setTimeout(() => input.write(answer + "\n"), 5);
  return { ask: createAsk({ input, output }), shown: () => shown };
}

describe("createAsk", () => {
  it("should accept a number from the list", async () => {
    const { ask, shown } = io("2");
    expect(await ask("Namespace", ["a", "b"])).toBe("b");
    expect(shown()).toContain("1) a");
    expect(shown()).toContain("2) b");
  });

  it("should accept a typed name not in the list", async () => {
    const { ask } = io("other");
    expect(await ask("Namespace", ["a"])).toBe("other");
  });

  it("should treat an empty answer or an out-of-range number as cancel", async () => {
    expect(await io("").ask("Q", ["a"])).toBeNull();
    expect(await io("9").ask("Q", ["a"])).toBeNull();
  });
});
