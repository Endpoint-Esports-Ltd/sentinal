/**
 * Git-derived restore inputs (Phase 10 Task 9): branch + changed files feed
 * the session-start query and the entity list. Failures → empty, never throw.
 */

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import {
  gitRestoreInputs,
  gitRestoreInputsAsync,
  parsePorcelain,
} from "./restore-git.js";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf-8" });

describe("gitRestoreInputs", () => {
  let repo: string;
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "sentinal-restore-git-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.ts"), "a\n");
    writeFileSync(join(repo, "b.ts"), "b\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    git(repo, "checkout", "-qb", "feat/ledger-sync");
    writeFileSync(join(repo, "a.ts"), "changed\n");
    writeFileSync(join(repo, "new.ts"), "n\n");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("returns the branch and the changed + untracked files", () => {
    const r = gitRestoreInputs(repo);
    expect(r.branch).toBe("feat/ledger-sync");
    expect(r.changedFiles.sort()).toEqual(["a.ts", "new.ts"]);
  });

  it("is empty outside a repository", () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinal-norepo-"));
    try {
      expect(gitRestoreInputs(dir)).toEqual({ branch: "", changedFiles: [] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("is empty when git fails or times out (injected runner)", () => {
    expect(
      gitRestoreInputs(repo, {
        run: () => ({ status: null, stdout: "" }),
      }),
    ).toEqual({ branch: "", changedFiles: [] });
  });

  it("a detached HEAD has no branch", () => {
    const r = gitRestoreInputs(repo, {
      run: (args) =>
        args[0] === "rev-parse"
          ? { status: 0, stdout: "HEAD\n" }
          : { status: 0, stdout: "" },
    });
    expect(r.branch).toBe("");
  });
});

describe("gitRestoreInputsAsync (sidecar path: never blocks the event loop)", () => {
  let repo: string;
  beforeAll(() => {
    repo = mkdtempSync(join(tmpdir(), "sentinal-restore-git-async-"));
    git(repo, "init", "-q", "-b", "main");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "config", "user.name", "t");
    writeFileSync(join(repo, "a.ts"), "a\n");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "init");
    git(repo, "checkout", "-qb", "feat/x");
    writeFileSync(join(repo, "a.ts"), "b\n");
  });
  afterAll(() => rmSync(repo, { recursive: true, force: true }));

  it("matches the sync result", async () => {
    expect(await gitRestoreInputsAsync(repo)).toEqual(gitRestoreInputs(repo));
  });

  it("lets timers run while git is in flight", async () => {
    let ticked = false;
    setTimeout(() => (ticked = true), 0);
    const p = gitRestoreInputsAsync(repo);
    await new Promise((r) => setTimeout(r, 1));
    expect(ticked).toBe(true);
    expect((await p).branch).toBe("feat/x");
  });

  it("is empty outside a repository and on a failing runner", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sentinal-norepo-async-"));
    try {
      expect(await gitRestoreInputsAsync(dir)).toEqual({
        branch: "",
        changedFiles: [],
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(
      await gitRestoreInputsAsync(repo, {
        run: async () => ({ status: null, stdout: "" }),
      }),
    ).toEqual({ branch: "", changedFiles: [] });
  });
});

describe("parsePorcelain", () => {
  it("takes the new path of a rename, unquotes, caps at 50", () => {
    const lines = [
      " M src/a.ts",
      "R  old.ts -> src/renamed.ts",
      '?? "with space.ts"',
      ...Array.from({ length: 60 }, (_, i) => `?? f${i}.ts`),
    ].join("\n");
    const files = parsePorcelain(lines);
    expect(files.slice(0, 3)).toEqual([
      "src/a.ts",
      "src/renamed.ts",
      "with space.ts",
    ]);
    expect(files).toHaveLength(50);
  });
});
