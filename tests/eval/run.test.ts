import { describe, expect, it } from "bun:test";
import { join, resolve } from "node:path";
import { parseRunArgs, resolveOutDir } from "./run.js";

const evalDir = resolve(import.meta.dir);

describe("parseRunArgs", () => {
  it("defaults to the synthetic corpus, hybrid-gte and a 0.03 max drop", () => {
    const a = parseRunArgs([]);
    expect(a.corpus).toBe(join(evalDir, "fixtures", "synthetic-v1.json"));
    expect(a.adapter).toBe("hybrid-gte");
    expect(a.maxDrop).toBe(0.03);
    expect(a.updateBaseline).toBe(false);
    expect(a.out).toBeUndefined();
  });

  it("parses every flag", () => {
    const a = parseRunArgs([
      "--corpus",
      "/x/c.json",
      "--adapter",
      "fts-identsplit",
      "--max-drop",
      "0.05",
      "--update-baseline",
      "--out",
      "/o",
    ]);
    expect(a).toMatchObject({
      corpus: "/x/c.json",
      adapter: "fts-identsplit",
      maxDrop: 0.05,
      updateBaseline: true,
      out: "/o",
    });
  });

  it("rejects unknown flags, missing values and a bad adapter name", () => {
    expect(() => parseRunArgs(["--nope"])).toThrow(/Unknown/);
    expect(() => parseRunArgs(["--corpus"])).toThrow(/value/);
    expect(() => parseRunArgs(["--adapter", "../evil"])).toThrow(/adapter/);
    expect(() => parseRunArgs(["--max-drop", "x"])).toThrow(/max-drop/);
  });
});

describe("parseRunArgs --against", () => {
  it("takes a reference adapter name and validates it", () => {
    expect(parseRunArgs([]).against).toBeUndefined();
    expect(parseRunArgs(["--against", "fts-identsplit"]).against).toBe(
      "fts-identsplit",
    );
    expect(() => parseRunArgs(["--against", "../x"])).toThrow();
    expect(() => parseRunArgs(["--against"])).toThrow();
  });

  it("refuses --against together with --update-baseline", () => {
    expect(() =>
      parseRunArgs(["--against", "fts-identsplit", "--update-baseline"]),
    ).toThrow(/--against/);
  });
});

describe("resolveOutDir", () => {
  it("in-repo fixtures write to tests/eval/out", () => {
    expect(
      resolveOutDir(join(evalDir, "fixtures", "synthetic-v1.json"), undefined, {
        SENTINAL_HOME: "/h",
      }),
    ).toBe(join(evalDir, "out"));
  });

  it("external corpora write to $SENTINAL_HOME/eval, or --out", () => {
    expect(resolveOutDir("/p/c.json", undefined, { SENTINAL_HOME: "/h" })).toBe(
      "/h/eval",
    );
    expect(resolveOutDir("/p/c.json", "/o", {})).toBe("/o");
  });
});
