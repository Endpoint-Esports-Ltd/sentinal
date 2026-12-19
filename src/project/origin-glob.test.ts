import { describe, it, expect } from "bun:test";
import { matchOriginGlob } from "./origin-glob.js";

describe("matchOriginGlob", () => {
  const rows: Array<[string, string | null, boolean]> = [
    // `*` = exactly one segment
    [
      "github.com/endpoint-esports-ltd/*",
      "github.com/endpoint-esports-ltd/sentinal",
      true,
    ],
    [
      "github.com/endpoint-esports-ltd/*",
      "github.com/Endpoint-Esports-Ltd/Sentinal",
      true,
    ],
    [
      "GitHub.com/Endpoint-Esports-Ltd/*",
      "github.com/endpoint-esports-ltd/sentinal",
      true,
    ],
    [
      "github.com/endpoint-esports-ltd/*",
      "github.com/endpoint-esports-ltd",
      false,
    ],
    [
      "github.com/endpoint-esports-ltd/*",
      "github.com/endpoint-esports-ltd/a/b",
      false,
    ],
    ["github.com/endpoint-esports-ltd/*", "github.com/other/sentinal", false],
    [
      "*/endpoint-esports-ltd/sentinal",
      "gitlab.com/endpoint-esports-ltd/sentinal",
      true,
    ],
    // `*` inside a segment
    ["github.com/org/sentinal-*", "github.com/org/sentinal-docs", true],
    ["github.com/org/sentinal-*", "github.com/org/other", false],
    ["github.com/org/sentinal-*", "github.com/org/sentinal-x/y", false],
    // `**` = any depth (zero or more segments)
    ["gitlab.com/group/**", "gitlab.com/group/sub/deeper/repo", true],
    ["gitlab.com/group/**", "gitlab.com/group/repo", true],
    ["gitlab.com/group/**", "gitlab.com/group", true],
    ["gitlab.com/group/**", "gitlab.com/groupie/repo", false],
    ["gitlab.com/**/repo", "gitlab.com/a/b/c/repo", true],
    ["gitlab.com/**/repo", "gitlab.com/repo", true],
    ["gitlab.com/**/repo", "gitlab.com/a/b/other", false],
    ["**/sentinal", "github.com/endpoint-esports-ltd/sentinal", true],
    ["**", "anything/at/all", true],
    // exact and literal characters
    ["github.com/org/repo", "github.com/org/repo", true],
    ["github.com/org/repo/", "github.com/org/repo", true],
    ["github.com/org/re.o", "github.com/org/repo", false],
    ["github.com/org/rep?", "github.com/org/repo", false],
    ["github.com/org/rep?", "github.com/org/rep?", true],
    ["github.com/org/[r]epo", "github.com/org/repo", false],
    // empty / null
    ["", "github.com/org/repo", false],
    ["github.com/*/*", null, false],
    ["github.com/*/*", "", false],
  ];

  for (const [pattern, name, expected] of rows) {
    it(`should return ${expected} for ${JSON.stringify(pattern)} vs ${JSON.stringify(name)}`, () => {
      expect(matchOriginGlob(pattern, name)).toBe(expected);
    });
  }

  it("should finish quickly on pathological patterns (no backtracking blow-up)", () => {
    const pattern = Array(30).fill("**").join("/") + "/x";
    const name = Array(40).fill("a").join("/");
    const t0 = performance.now();
    expect(matchOriginGlob(pattern, name)).toBe(false);
    expect(performance.now() - t0).toBeLessThan(200);
  });
});
