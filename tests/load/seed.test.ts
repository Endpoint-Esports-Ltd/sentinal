import { describe, expect, it } from "bun:test";
import { projectId, queries, vector } from "./seed.js";

describe("load seed helpers", () => {
  it("should derive a valid, size-specific project id", () => {
    expect(projectId(1000)).toMatch(/^pid1_[0-9a-f]{64}$/);
    expect(projectId(1000)).not.toBe(projectId(10_000));
  });

  it("should produce unit vectors of the model's dimension", () => {
    let s = 1;
    const r = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const v = JSON.parse(vector(3, r)) as number[];
    expect(v.length).toBe(384);
    expect(Math.hypot(...v)).toBeCloseTo(1, 3);
  });

  it("should produce the same queries on every run", () => {
    expect(queries(5)).toEqual(queries(5));
    expect(queries(5).every((q) => q.split(" ").length === 3)).toBe(true);
  });
});
