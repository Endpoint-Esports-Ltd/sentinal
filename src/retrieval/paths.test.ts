import { describe, expect, it } from "bun:test";
import { normalizePaths } from "./paths.js";

const mac = { repoRoot: "/Users/dev/work/app", home: "/Users/dev" };

describe("normalizePaths", () => {
  it("makes paths under the repo root repo-relative and the home ~", () => {
    expect(
      normalizePaths(
        "Edited /Users/dev/work/app/src/a.ts and /Users/dev/.zshrc",
        mac,
      ),
    ).toBe("Edited src/a.ts and ~/.zshrc");
  });

  it("maps the repo root itself to '.'", () => {
    expect(normalizePaths("cd /Users/dev/work/app && ls", mac)).toBe(
      "cd . && ls",
    );
  });

  it("does not match a sibling directory sharing the prefix", () => {
    expect(normalizePaths("/Users/dev/work/app-other/x.ts", mac)).toBe(
      "~/work/app-other/x.ts",
    );
  });

  it("handles several roots (any checkout or worktree of the repo)", () => {
    const opts = {
      repoRoots: [
        "/Users/dev/work/app",
        "/Users/dev/work/app/.orca/worktrees/feature",
      ],
      home: "/Users/dev",
    };
    expect(
      normalizePaths(
        "/Users/dev/work/app/.orca/worktrees/feature/src/b.ts vs /Users/dev/work/app/src/b.ts",
        opts,
      ),
    ).toBe("src/b.ts vs src/b.ts");
  });

  it("treats /private/var and /var as the same macOS path", () => {
    const opts = { repoRoot: "/var/folders/x/T/repo", home: "/Users/dev" };
    expect(normalizePaths("/private/var/folders/x/T/repo/a.ts", opts)).toBe(
      "a.ts",
    );
    const opts2 = {
      repoRoot: "/private/var/folders/x/T/repo",
      home: "/Users/dev",
    };
    expect(normalizePaths("at /var/folders/x/T/repo/a.ts", opts2)).toBe(
      "at a.ts",
    );
  });

  it("handles Linux homes", () => {
    expect(
      normalizePaths("/home/ci/proj/lib/x.ts and /home/ci/.cache/y", {
        repoRoot: "/home/ci/proj",
        home: "/home/ci",
      }),
    ).toBe("lib/x.ts and ~/.cache/y");
  });

  it("handles Windows paths case-insensitively and emits forward slashes", () => {
    const opts = { repoRoot: "C:\\Users\\Dev\\proj", home: "C:\\Users\\Dev" };
    expect(
      normalizePaths(
        "c:\\users\\dev\\proj\\src\\a.ts; C:\\Users\\Dev\\x",
        opts,
      ),
    ).toBe("src/a.ts; ~/x");
    expect(normalizePaths("C:/Users/Dev/proj/src/a.ts", opts)).toBe("src/a.ts");
  });

  it("is idempotent", () => {
    const once = normalizePaths(
      "in `/Users/dev/work/app/src/x.ts` (see /Users/dev/notes)",
      mac,
    );
    expect(once).toBe("in `src/x.ts` (see ~/notes)");
    expect(normalizePaths(once, mac)).toBe(once);
  });

  it("does not rewrite the home inside another word", () => {
    expect(normalizePaths("/Users/devops/x", mac)).toBe("/Users/devops/x");
  });

  it("is a no-op without roots or home", () => {
    expect(normalizePaths("/a/b", {})).toBe("/a/b");
  });
});
