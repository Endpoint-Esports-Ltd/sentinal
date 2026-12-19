import { describe, expect, it } from "bun:test";
import { extractEntities, entityKey } from "./entities.js";

describe("extractEntities", () => {
  it("extracts files, parent dirs, symbols and packages deterministically", () => {
    const entities = extractEntities({
      title: "Fix resolveTransformers fallback",
      content:
        'In `src/memory/native-deps.ts` the createRequire path failed; import { z } from "zod" and @huggingface/transformers.',
      filePaths: ["src/memory/setup.ts"],
    });
    const keys = entities.map(entityKey);
    expect(keys).toContain("file:src/memory/setup.ts");
    expect(keys).toContain("file:src/memory/native-deps.ts");
    expect(keys).toContain("dir:src/memory");
    expect(keys).toContain("dir:src");
    expect(keys).toContain("symbol:resolveTransformers");
    expect(keys).toContain("symbol:createRequire");
    expect(keys).toContain("package:zod");
    expect(keys).toContain("package:@huggingface/transformers");
    // deterministic, sorted, deduped
    expect(keys).toEqual([...new Set(keys)].sort());
    expect(extractEntities({ title: "x", content: "y" })).toEqual([]);
  });

  it("does not treat ordinary words or URLs as entities", () => {
    const keys = extractEntities({
      title: "Plain title",
      content: "See https://example.com/a/b for details. Something happened.",
    }).map(entityKey);
    expect(keys.filter((k) => k.startsWith("file:"))).toEqual([]);
    expect(keys.filter((k) => k.startsWith("symbol:"))).toEqual([]);
  });

  it("extracts snake_case and backticked identifiers", () => {
    const keys = extractEntities({
      title: "t",
      content: "set `maxTokens` via max_text_length and `run`",
    }).map(entityKey);
    expect(keys).toContain("symbol:maxTokens");
    expect(keys).toContain("symbol:max_text_length");
    expect(keys).not.toContain("symbol:run");
  });
});
