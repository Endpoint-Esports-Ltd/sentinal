import { describe, expect, it } from "bun:test";
import { createFakeEmbedder } from "./fake-embedder.js";

describe("fake embedder", () => {
  it("should be deterministic and normalized", async () => {
    const e = createFakeEmbedder();
    const [a] = await e.embedQueries(["parseConfig error"]);
    const [b] = await e.embedQueries(["parseConfig error"]);
    expect([...a!]).toEqual([...b!]);
    expect(Math.hypot(...a!)).toBeCloseTo(1, 5);
    expect(e.modelKey).toBe("fake|fp32|384");
  });

  it("should make texts sharing identifiers closer than unrelated ones", async () => {
    const e = createFakeEmbedder();
    const [q, near, far] = await e.embedQueries([
      "parseConfig",
      "parseConfig threw an error",
      "unrelated words entirely",
    ]);
    const dot = (x: Float32Array, y: Float32Array) =>
      x.reduce((s, v, i) => s + v * y[i]!, 0);
    expect(dot(q!, near!)).toBeGreaterThan(dot(q!, far!));
  });
});
