import { describe, expect, it } from "bun:test";
import { composeEmbeddingText } from "./compose.js";

describe("composeEmbeddingText", () => {
  it("puts type, title, tags and file basenames on the first line, then the content", () => {
    const text = composeEmbeddingText({
      type: "decision",
      title: "Use RRF for fusion",
      content: "Scores are not comparable.",
      tags: ["search", "ranking"],
      filePaths: ["src/memory/search/orchestrator.ts", "/abs/path/rrf.ts"],
    });
    expect(text).toBe(
      "decision | Use RRF for fusion | tags: search, ranking | files: orchestrator.ts, rrf.ts\nScores are not comparable.",
    );
  });

  it("handles missing tags and files, and Windows separators", () => {
    expect(
      composeEmbeddingText({
        type: "fix",
        title: "t",
        content: "c",
        filePaths: ["C:\\repo\\src\\a.ts"],
      }),
    ).toBe("fix | t | tags:  | files: a.ts\nc");
    expect(
      composeEmbeddingText({ type: "fix", title: "t", content: "c" }),
    ).toBe("fix | t | tags:  | files: \nc");
  });
});
