import { describe, expect, it } from "bun:test";
import { checkCitation, citationHash, citedText } from "./citations.js";

const file = "line1\nline2\nline3\nline4\n";

describe("citations", () => {
  it("hashes with sha256 hex and ignores CRLF vs LF", () => {
    expect(citationHash("a\nb")).toMatch(/^[0-9a-f]{64}$/);
    expect(citationHash("a\r\nb")).toBe(citationHash("a\nb"));
  });

  it("cites a 1-based inclusive line range, or the whole file", () => {
    expect(citedText(file, { start: 2, end: 3 })).toBe("line2\nline3");
    expect(citedText(file)).toBe(file);
  });

  it("is fresh when the cited text still hashes the same", async () => {
    const c = {
      path: "src/a.ts",
      lines: { start: 2, end: 3 },
      contentHash: citationHash("line2\nline3"),
    };
    expect(await checkCitation(c, async () => file)).toBe("fresh");
    // a sync reader works too
    expect(await checkCitation(c, () => file)).toBe("fresh");
  });

  it("is stale when the content changed", async () => {
    const c = { path: "src/a.ts", contentHash: citationHash(file) };
    expect(await checkCitation(c, () => file + "more\n")).toBe("stale");
  });

  it("is missing when the file cannot be read or the range is gone", async () => {
    const c = { path: "gone.ts", contentHash: citationHash("x") };
    expect(await checkCitation(c, () => null)).toBe("missing");
    expect(
      await checkCitation(c, () => {
        throw new Error("ENOENT");
      }),
    ).toBe("missing");
    expect(
      await checkCitation({ ...c, lines: { start: 50, end: 60 } }, () => file),
    ).toBe("missing");
  });
});
