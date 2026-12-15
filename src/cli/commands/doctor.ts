/**
 * `sentinal doctor` — which OpenCode is installed, which plugin artifacts are
 * on disk at which baked version, which one that OpenCode loads, and the
 * running sidecar's version (OpenCode 2 support, Task 8).
 *
 * Exit 1 when the artifact the detected OpenCode major loads is missing, has
 * no baked version, or was baked for a different version than this binary.
 * "OpenCode not installed" and "sidecar not running" are reported, never
 * failures.
 *
 * `runDoctor` is pure over injected deps; the commander action only prints.
 * ⛔ The sidecar probe uses `SidecarClient.connect()` only — never
 * `connectWithRetry()`/`autoStartSidecar()`: starting a sidecar to ask its
 * version would report the new binary's version (see sidecar-staleness.ts).
 */

import type { Command } from "commander";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { run, resolveXdgConfig } from "../../utils/shell.js";
import {
  V1_PLUGIN_FILE,
  V2_INDEX_FILE,
  V2_PLUGIN_DIR,
  readBakedVersion,
} from "./opencode-plugin-artifacts.js";
import {
  detectOpenCodeVersion,
  majorOf,
  type OpenCodeMajor,
  type VersionRunner,
} from "./opencode-version.js";

export interface DoctorDeps {
  /** This binary's version. */
  binaryVersion: string;
  /** The OpenCode config dir (`$XDG_CONFIG_HOME/opencode`). */
  configDir: string;
  /** Runs `opencode --version`. */
  run: VersionRunner;
  /** File contents, or null when absent/unreadable. */
  readFile: (path: string) => string | null;
  /** Running sidecar's /health version, or null when none runs. */
  sidecarVersion: () => Promise<string | null>;
}

export interface DoctorResult {
  lines: string[];
  exitCode: 0 | 1;
}

interface Artifact {
  major: OpenCodeMajor;
  rel: string;
}

const ARTIFACTS: Artifact[] = [
  { major: 1, rel: `plugins/${V1_PLUGIN_FILE}` },
  { major: 2, rel: `plugins/${V2_PLUGIN_DIR}/${V2_INDEX_FILE}` },
];

const SIDECAR_TIMEOUT_MS = 2_000;

export async function runDoctor(deps: DoctorDeps): Promise<DoctorResult> {
  const lines: string[] = [];
  const problems: string[] = [];

  lines.push(`sentinal ${deps.binaryVersion} (binary)`);

  const ocVersion = detectOpenCodeVersion(deps.run);
  const major = majorOf(ocVersion);
  if (ocVersion === null) lines.push("OpenCode: not installed");
  else if (major === null)
    lines.push(`OpenCode ${ocVersion} (unsupported major)`);
  else lines.push(`OpenCode ${ocVersion} (major ${major})`);

  lines.push(`Plugin artifacts (${deps.configDir}):`);
  for (const a of ARTIFACTS) {
    const text = deps.readFile(join(deps.configDir, ...a.rel.split("/")));
    const baked = text === null ? null : readBakedVersion(text);
    const state =
      text === null
        ? "missing"
        : baked === null
          ? "installed, no baked version"
          : `installed, v${baked}`;
    lines.push(`  [V${a.major}] ${a.rel}: ${state}`);
    if (a.major !== major) continue;
    if (text === null) problems.push(`${a.rel} is missing`);
    else if (baked === null) problems.push(`${a.rel} has no baked version`);
    else if (baked !== deps.binaryVersion)
      problems.push(
        `${a.rel} is v${baked} but the binary is v${deps.binaryVersion}`,
      );
  }

  const sidecar = await probeSidecar(deps.sidecarVersion);
  lines.push(`Sidecar: ${sidecar ?? "not running"}`);

  const loaded = ARTIFACTS.find((a) => a.major === major);
  if (loaded) lines.push(`OpenCode ${major} loads ${loaded.rel}`);

  if (problems.length > 0) {
    lines.push("Problems:");
    for (const p of problems) lines.push(`  - ${p}`);
    lines.push("Fix: run `sentinal install opencode`.");
    return { lines, exitCode: 1 };
  }
  lines.push("OK");
  return { lines, exitCode: 0 };
}

/** Best-effort, time-boxed sidecar version; any failure reads as not running. */
async function probeSidecar(
  probe: () => Promise<string | null>,
): Promise<string | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), SIDECAR_TIMEOUT_MS);
    });
    return (await Promise.race([probe(), timeout])) ?? null;
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function readFileOrNull(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf-8") : null;
  } catch {
    return null;
  }
}

async function defaultSidecarVersion(): Promise<string | null> {
  const { SidecarClient } = await import("../../sidecar/client.js");
  const client = await SidecarClient.connect();
  if (!client) return null;
  const health = await client.health();
  return health?.version ?? null;
}

export function registerDoctorCommand(program: Command): void {
  program
    .command("doctor")
    .description(
      "Report OpenCode version, installed plugin artifacts and the sidecar version",
    )
    .action(async () => {
      const { getVersion } = await import("../index.js");
      const result = await runDoctor({
        binaryVersion: getVersion(),
        configDir: join(resolveXdgConfig(), "opencode"),
        run,
        readFile: readFileOrNull,
        sidecarVersion: defaultSidecarVersion,
      });
      for (const line of result.lines) console.log(line);
      process.exitCode = result.exitCode;
    });
}
