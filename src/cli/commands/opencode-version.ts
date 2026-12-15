/**
 * Detect the installed OpenCode version / major (OpenCode 2 support, Task 8).
 *
 * OpenCode 1 loads `plugins/sentinal.mjs` via the `plugin` config entry;
 * OpenCode 2 auto-discovers the `plugins/sentinal/` directory. The installer
 * writes both and reports the major; `sentinal doctor` uses it to decide which
 * artifact must be present.
 */

import { run, type RunResult } from "../../utils/shell.js";

/** Runs a command synchronously. May throw when the binary does not exist. */
export type VersionRunner = (cmd: string[]) => RunResult;

export type OpenCodeMajor = 1 | 2;

const SEMVER_RE = /(\d+)\.(\d+)\.(\d+)(?:[-+][0-9A-Za-z.-]+)?/;

/** Extract the first semver from `opencode --version` output, or null. */
export function parseOpenCodeVersion(output: string): string | null {
  const m = SEMVER_RE.exec(output);
  return m ? m[0] : null;
}

/** The full OpenCode version string, or null (missing / failed / unparsable). */
export function detectOpenCodeVersion(
  runner: VersionRunner = run,
): string | null {
  try {
    const res = runner(["opencode", "--version"]);
    if (!res.ok) return null;
    return parseOpenCodeVersion(`${res.stdout}\n${res.stderr}`);
  } catch {
    return null;
  }
}

/** Major of a version string when it is a supported one (1 or 2), else null. */
export function majorOf(version: string | null): OpenCodeMajor | null {
  if (!version) return null;
  const major = Number(version.split(".")[0]);
  return major === 1 || major === 2 ? major : null;
}

/** `1 | 2` for a supported installed OpenCode, `null` otherwise. */
export function detectOpenCodeMajor(
  runner: VersionRunner = run,
): OpenCodeMajor | null {
  return majorOf(detectOpenCodeVersion(runner));
}
