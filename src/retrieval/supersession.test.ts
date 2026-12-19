import { describe, expect, it } from "bun:test";
import { findSuperseded, supersedes, titleSimilarity } from "./supersession.js";

const obs = (
  id: number,
  o: Partial<{
    type: string;
    title: string;
    filePaths: string[];
    timestamp: number;
  }> = {},
) => ({
  id,
  type: "fix",
  title: "Fixed sidecar socket retry in client.ts",
  filePaths: ["src/sidecar/client.ts"],
  timestamp: id * 1000,
  ...o,
});

describe("titleSimilarity", () => {
  it("is token Jaccard with numbers masked and case ignored", () => {
    expect(titleSimilarity("Fix bug 12 in A", "fix BUG 13 in a")).toBe(1);
    expect(titleSimilarity("alpha beta", "gamma delta")).toBe(0);
    expect(titleSimilarity("", "")).toBe(0);
  });
});

describe("supersedes", () => {
  it("newer same-type, same-file, near-duplicate title supersedes the older", () => {
    expect(supersedes(obs(2), obs(1))).toBe(true);
    expect(supersedes(obs(1), obs(2))).toBe(false); // older never supersedes
  });

  it("never across types, without a shared file, or for different titles", () => {
    expect(supersedes(obs(2, { type: "decision" }), obs(1))).toBe(false);
    expect(supersedes(obs(2, { filePaths: ["src/other.ts"] }), obs(1))).toBe(
      false,
    );
    expect(
      supersedes(obs(2, { filePaths: [] }), obs(1, { filePaths: [] })),
    ).toBe(false);
    expect(
      supersedes(obs(2, { title: "Completely different topic here" }), obs(1)),
    ).toBe(false);
  });

  it("matches file paths across separators", () => {
    expect(
      supersedes(obs(2, { filePaths: ["src\\sidecar\\client.ts"] }), obs(1)),
    ).toBe(true);
  });

  it("does not supersede itself", () => {
    expect(supersedes(obs(1), obs(1))).toBe(false);
  });
});

describe("findSuperseded", () => {
  it("returns the ids a new observation supersedes", () => {
    expect(
      findSuperseded(obs(5), [
        obs(1),
        obs(2, { type: "error" }),
        obs(3),
        obs(9),
      ]),
    ).toEqual([1, 3]);
  });
});
