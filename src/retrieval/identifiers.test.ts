import { describe, expect, it } from "bun:test";
import { ftsOrQuery, identifierTokens, queryTerms } from "./identifiers.js";

describe("identifierTokens", () => {
  it("splits camelCase, PascalCase and acronyms, keeping the whole identifier", () => {
    expect(identifierTokens("call resolveTransformersV3 now")).toEqual([
      "resolvetransformersv3",
      "resolve",
      "transformers",
      "v3",
    ]);
    expect(identifierTokens("HTTPServer")).toEqual([
      "httpserver",
      "http",
      "server",
    ]);
  });

  it("splits snake_case, kebab-case, dotted names and paths", () => {
    expect(identifierTokens("MAX_TEXT_LENGTH")).toEqual([
      "max_text_length",
      "max",
      "text",
      "length",
    ]);
    expect(identifierTokens("src/memory/native-deps.ts")).toEqual([
      "src/memory/native-deps.ts",
      "src",
      "memory",
      "native",
      "deps",
      "ts",
    ]);
  });

  it("ignores plain words and dedupes in order", () => {
    expect(identifierTokens("plain words only")).toEqual([]);
    expect(identifierTokens("fooBar fooBar foo_bar")).toEqual([
      "foobar",
      "foo",
      "bar",
      "foo_bar",
    ]);
  });
});

describe("queryTerms", () => {
  it("lowercases, drops stop words and dedupes", () => {
    expect(queryTerms("How does the Sidecar retry the socket?")).toEqual([
      "sidecar",
      "retry",
      "socket",
    ]);
  });
});

describe("ftsOrQuery", () => {
  it("ORs quoted terms plus identifier parts", () => {
    expect(ftsOrQuery("resolveTransformers bug")).toBe(
      '"resolvetransformers" OR "bug" OR "resolve" OR "transformers"',
    );
  });

  it("returns an empty string when nothing is left", () => {
    expect(ftsOrQuery("the of and")).toBe("");
  });

  it("strips characters FTS5 would parse as syntax", () => {
    expect(ftsOrQuery('a "quoted" (thing)*')).toBe('"quoted" OR "thing"');
  });
});
