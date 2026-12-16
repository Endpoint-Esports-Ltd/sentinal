/**
 * Detect the installed OpenCode version / major (OpenCode 2 support, Task 8).
 *
 * OpenCode 1 loads `plugins/sentinal.mjs` via the `plugin` config entry;
 * OpenCode 2 auto-discovers the `plugins/sentinal/` directory. The installer
 * writes both and reports the major; `sentinal doctor` uses it to decide which
 * artifact must be present.
 */

import { run, type RunResult } from "../../utils/shell.js";
import { V2_PLUGIN_DIR } from "./opencode-plugin-artifacts.js";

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

// ─── Supported versions ─────────────────────────────────────────────────────
// Only the LATEST OpenCode 2.x is supported (2.5.1, the version every V2 spike
// and E2E ran against). OpenCode 1.x stays supported (deprecated).

/** The oldest supported OpenCode 2 release. */
export const MIN_OPENCODE_V2 = "2.5.1";

/**
 * The oldest Claude Code verified to work with the built-in Claude Agent
 * provider. 2.1.287 does not report its version in the SDK handshake, so
 * OpenCode 2.5.1 fails every request ("did not report its version"); 2.1.345
 * (Homebrew stable, 2026-12-16) and 2.1.348 report it. The real cutoff lies
 * between 2.1.288 and 2.1.345 — this is the lowest verified, not a guess.
 */
export const MIN_CLAUDE_CODE = "2.1.345";

/** -1 / 0 / 1 comparing the numeric `x.y.z` parts (suffixes ignored). */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const parts = (v: string) =>
    v
      .split(/[-+]/)[0]!
      .split(".")
      .map((n) => Number(n) || 0);
  const x = parts(a);
  const y = parts(b);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d > 0 ? 1 : -1;
  }
  return 0;
}

/** OpenCode 1.x, or 2.x at or above MIN_OPENCODE_V2. */
export function isSupportedOpenCode(version: string | null): boolean {
  const major = majorOf(version);
  if (major === 1) return true;
  return major === 2 && compareVersions(version!, MIN_OPENCODE_V2) >= 0;
}

/** The installed Claude Code version (`claude --version`), or null. */
export function detectClaudeCodeVersion(
  runner: VersionRunner = run,
): string | null {
  try {
    const res = runner(["claude", "--version"]);
    if (!res.ok) return null;
    return parseOpenCodeVersion(`${res.stdout}\n${res.stderr}`);
  } catch {
    return null;
  }
}

/**
 * What the installer says about the detected OpenCode: the artifact it loads,
 * and a warning for an OpenCode 2 below the supported floor. Pure (tested).
 */
export function openCodeInstallNotes(
  version: string | null,
): { level: "ok" | "warn"; text: string }[] {
  const major = majorOf(version);
  if (major === 2) {
    const notes: { level: "ok" | "warn"; text: string }[] = [
      {
        level: "ok",
        text: `OpenCode ${version} detected — loads plugins/${V2_PLUGIN_DIR}/ (V2)`,
      },
    ];
    if (!isSupportedOpenCode(version))
      notes.push({
        level: "warn",
        text: `! OpenCode ${version} is older than the supported ${MIN_OPENCODE_V2} — upgrade OpenCode (only the latest 2.x is supported)`,
      });
    return notes;
  }
  if (major === 1)
    return [
      {
        level: "ok",
        text: `OpenCode ${version} detected — loads plugins/sentinal.mjs (V1)`,
      },
    ];
  return [
    {
      level: "warn",
      text: `! OpenCode version not recognised (${version ?? "unknown"}) — installing both plugin artifacts`,
    },
  ];
}
