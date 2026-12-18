/**
 * Git-derived restore inputs (Phase 10): the current branch and the changed
 * (incl. untracked) files of a checkout. They feed the session-start query
 * (`buildSemanticQuery`) and the entity list of `buildRestoreLists`.
 * Two short `git` calls, each bounded by `timeoutMs`; any failure → empty.
 * The sidecar uses `gitRestoreInputsAsync` (never blocks its event loop);
 * the sync form is for one-shot hook processes (`buildSemanticQuery`).
 * Untracked files use git's default mode (an untracked directory is one
 * entry), which keeps `git status` cheap in large checkouts.
 */

import { execFile, spawnSync } from "node:child_process";

export interface GitRestoreInputs {
  /** Branch name; "" when detached, not a repo, or git failed. */
  branch: string;
  /** Repo-relative changed + untracked files (≤ 50). */
  changedFiles: string[];
}

export interface GitResult {
  status: number | null;
  stdout: string;
}

export type GitRunner = (args: string[]) => GitResult;
export type AsyncGitRunner = (args: string[]) => Promise<GitResult>;

export interface GitRestoreOptions<Run = GitRunner> {
  /** Per-call timeout (default 500 ms). */
  timeoutMs?: number;
  /** Injectable for tests. */
  run?: Run;
}

const HEAD_ARGS = ["rev-parse", "--abbrev-ref", "HEAD"];
const STATUS_ARGS = ["status", "--porcelain"];

function toInputs(head: GitResult, status: GitResult): GitRestoreInputs {
  const name = head.stdout.trim();
  return {
    branch: name === "HEAD" ? "" : name,
    changedFiles: status.status === 0 ? parsePorcelain(status.stdout) : [],
  };
}

const MAX_FILES = 50;
const EMPTY: GitRestoreInputs = { branch: "", changedFiles: [] };

/** Paths from `git status --porcelain` (v1) output, ≤ 50. */
export function parsePorcelain(out: string): string[] {
  const files: string[] = [];
  for (const line of out.split("\n")) {
    if (line.length < 4) continue;
    let path = line.slice(3);
    const arrow = path.indexOf(" -> ");
    if (arrow !== -1) path = path.slice(arrow + 4);
    if (path.startsWith('"') && path.endsWith('"')) {
      path = path.slice(1, -1).replace(/\\(.)/g, "$1");
    }
    if (path) files.push(path);
    if (files.length >= MAX_FILES) break;
  }
  return files;
}

export function gitRestoreInputs(
  workspace: string,
  opts: GitRestoreOptions = {},
): GitRestoreInputs {
  const run: GitRunner =
    opts.run ??
    ((args) => {
      const r = spawnSync("git", ["-C", workspace, ...args], {
        encoding: "utf-8",
        timeout: opts.timeoutMs ?? 500,
        stdio: ["ignore", "pipe", "ignore"],
      });
      return { status: r.status, stdout: r.stdout ?? "" };
    });
  try {
    const head = run(HEAD_ARGS);
    if (head.status !== 0) return EMPTY;
    return toInputs(head, run(STATUS_ARGS));
  } catch {
    return EMPTY;
  }
}

/** `gitRestoreInputs` without blocking the event loop (sidecar `/context`). */
export async function gitRestoreInputsAsync(
  workspace: string,
  opts: GitRestoreOptions<AsyncGitRunner> = {},
): Promise<GitRestoreInputs> {
  const run: AsyncGitRunner =
    opts.run ??
    ((args) =>
      new Promise((resolve) => {
        execFile(
          "git",
          ["-C", workspace, ...args],
          { encoding: "utf-8", timeout: opts.timeoutMs ?? 500 },
          // any error (non-zero exit, timeout, git missing) is a failure
          (err, stdout) =>
            resolve(err ? { status: null, stdout: "" } : { status: 0, stdout }),
        );
      }));
  try {
    const head = await run(HEAD_ARGS);
    if (head.status !== 0) return EMPTY;
    return toInputs(head, await run(STATUS_ARGS));
  } catch {
    return EMPTY;
  }
}
