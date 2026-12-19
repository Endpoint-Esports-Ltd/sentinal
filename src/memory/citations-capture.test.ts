import { describe, it, expect, afterEach } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { citationHash } from "../retrieval/citations.js";
import { makeTmpDir } from "../test-helpers.js";
import { captureCitations, MAX_CITATIONS } from "./citations-capture.js";

let dir = "";
afterEach(() => {
  if (dir) rmSync(dir, { recursive: true, force: true });
  dir = "";
});

describe("captureCitations", () => {
  it("hashes existing small files (relative to the root, or absolute)", () => {
    dir = makeTmpDir();
    mkdirSync(join(dir, "src"));
    writeFileSync(join(dir, "src", "a.ts"), "export const a = 1;\r\n");
    writeFileSync(join(dir, "b.ts"), "b");
    const c = captureCitations(["src/a.ts", join(dir, "b.ts")], dir);
    expect(c).toEqual([
      { path: "src/a.ts", contentHash: citationHash("export const a = 1;\n") },
      { path: join(dir, "b.ts"), contentHash: citationHash("b") },
    ]);
  });

  it("skips missing files, directories and files over the size limit", () => {
    dir = makeTmpDir();
    mkdirSync(join(dir, "d"));
    writeFileSync(join(dir, "big.txt"), "x".repeat(2000));
    expect(
      captureCitations(["nope.ts", "d", "big.txt"], dir, { maxBytes: 1000 }),
    ).toEqual([]);
  });

  it("keeps at most MAX_CITATIONS, deduplicated", () => {
    dir = makeTmpDir();
    const files = Array.from({ length: MAX_CITATIONS + 5 }, (_, i) => {
      writeFileSync(join(dir, `f${i}.ts`), String(i));
      return `f${i}.ts`;
    });
    const c = captureCitations([files[0]!, ...files], dir);
    expect(c.length).toBe(MAX_CITATIONS);
    expect(new Set(c.map((x) => x.path)).size).toBe(MAX_CITATIONS);
  });

  it("never throws (no root, odd input)", () => {
    expect(captureCitations(["", "\0bad"], "/definitely/not/here")).toEqual([]);
  });
});
