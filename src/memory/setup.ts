/**
 * Memory Setup — `sentinal memory setup`
 *
 * Provisions `~/.sentinal/deps` with `sqlite-vec` and `@xenova/transformers`
 * so compiled binaries (which cannot bundle native deps) get vector search.
 * Installs via `bun add` when available, falling back to
 * `npm install --prefix`. Versions are pinned to the root package.json.
 *
 * OS matrix: Linux x64/arm64 needs no prerequisites (system SQLite loads
 * extensions); macOS additionally needs Homebrew SQLite (`brew install
 * sqlite`); Windows is out of scope (no Windows release binaries).
 */

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { platform } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { DEPS_DIR, nativeDepsStatus, SETUP_HINT } from "./native-deps.js";
import type { NativeDepsStatus, ResolveOptions } from "./native-deps.js";
import { loadCustomSqlite } from "./vector-store.js";
import { buildTransformersBundle, isBundleFresh } from "./setup-bundle.js";
import type { BundleBuildOptions, BundleBuildResult } from "./setup-bundle.js";
import {
  TRANSFORMERS_V3_VERSION,
  isV3BundleFresh,
  provisionTransformersV3,
  runV3Step,
  v3BackoffRemaining,
} from "./setup-v3.js";
import type { ProvisionV3Options, ProvisionV3Result } from "./setup-v3.js";

// ─── Types ───────────────────────────────────────────────────────────────────

/**
 * Runs a command, returns its exit code. Throws on spawn failure (ENOENT).
 * `env` holds extra variables merged over process.env (v3's CUDA skip).
 */
export type SetupSpawner = (
  cmd: string[],
  cwd: string,
  env?: Record<string, string>,
) => number;

export interface PinnedVersions {
  sqliteVec: string | null;
  transformers: string | null;
  /** `@huggingface/transformers` (retrieval core); never null — pinned fallback. */
  transformersV3: string;
}

export interface MemorySetupOptions {
  /** Override deps directory (default: ~/.sentinal/deps). */
  depsDir?: string;
  /** Injectable spawner for tests. Default: spawnSync with inherited stdio. */
  spawner?: SetupSpawner;
  /** Injectable status checker for tests. Default: nativeDepsStatus. */
  statusFn?: (opts: ResolveOptions) => Promise<NativeDepsStatus>;
  /** Injectable platform for tests. Default: os.platform(). */
  platformName?: string;
  /** Injectable Homebrew SQLite check for tests. Default: loadCustomSqlite. */
  sqliteLoader?: () => boolean;
  /** Injectable bundle builder for tests. Default: buildTransformersBundle. */
  bundleBuilder?: (opts: BundleBuildOptions) => Promise<BundleBuildResult>;
  /** Injectable bundle freshness check for tests. Default: isBundleFresh. */
  bundleFreshFn?: (depsDir: string) => boolean;
  /**
   * True when v3 needs no work (bundle fresh, or a failed attempt is still
   * backing off). Default: isV3BundleFresh || v3BackoffRemaining.
   */
  v3SatisfiedFn?: (depsDir: string) => boolean;
  /** True when the v3 bundle is built and current. Default: isV3BundleFresh. */
  v3FreshFn?: (depsDir: string) => boolean;
  /** Injectable v3 provisioner for tests. Default: provisionTransformersV3. */
  v3Provisioner?: (opts: ProvisionV3Options) => Promise<ProvisionV3Result>;
  /** Ignore the v3 failure back-off (explicit user runs). */
  forceV3?: boolean;
}

export interface MemorySetupResult {
  ok: boolean;
  report: string;
}

// ─── Version pinning ─────────────────────────────────────────────────────────

/**
 * Read the sqlite-vec / @xenova/transformers version ranges from the root
 * package.json. Returns nulls when unreadable (e.g. inside a compiled
 * binary) — install then falls back to latest.
 */
export function readPinnedVersions(): PinnedVersions {
  try {
    const here = dirname(fileURLToPath(import.meta.url));
    const pkgPath = join(here, "..", "..", "package.json");
    const pkg = JSON.parse(readFileSync(pkgPath, "utf-8")) as {
      dependencies?: Record<string, string>;
    };
    return {
      sqliteVec: pkg.dependencies?.["sqlite-vec"] ?? null,
      transformers: pkg.dependencies?.["@xenova/transformers"] ?? null,
      transformersV3:
        pkg.dependencies?.["@huggingface/transformers"] ??
        TRANSFORMERS_V3_VERSION,
    };
  } catch {
    // Compiled binary: never install an unpinned v3.
    return {
      sqliteVec: null,
      transformers: null,
      transformersV3: TRANSFORMERS_V3_VERSION,
    };
  }
}

function pinned(name: string, version: string | null): string {
  return version ? `${name}@${version}` : name;
}

// ─── Spawning ────────────────────────────────────────────────────────────────

/** Default spawner: run synchronously with inherited stdio. */
function defaultSpawner(
  cmd: string[],
  cwd: string,
  env?: Record<string, string>,
): number {
  const result = spawnSync(cmd[0]!, cmd.slice(1), {
    stdio: "inherit",
    cwd,
    env: env ? { ...process.env, ...env } : process.env,
  });
  if (result.error) throw result.error;
  return result.status ?? 1;
}

interface InstallAttempt {
  installer: "bun" | "npm" | null;
  exitCode: number;
}

/** Try `bun add` first, then `npm install --prefix`. */
function runInstall(
  spawner: SetupSpawner,
  depsDir: string,
  packages: string[],
): InstallAttempt {
  try {
    return {
      installer: "bun",
      exitCode: spawner(["bun", "add", ...packages], depsDir),
    };
  } catch {
    /* bun unavailable — fall through to npm */
  }

  try {
    return {
      installer: "npm",
      exitCode: spawner(
        ["npm", "install", "--prefix", depsDir, ...packages],
        depsDir,
      ),
    };
  } catch {
    return { installer: null, exitCode: 1 };
  }
}

// ─── Concurrency lock ────────────────────────────────────────────────────────

const LOCK_FILE = ".setup.lock";
/** Locks older than this are considered stale (crashed setup). */
const LOCK_STALE_MS = 10 * 60 * 1000;

/** Returns the live holder PID, or null when the lock is free/stale. */
function lockHolder(depsDir: string): number | null {
  try {
    const raw = JSON.parse(readFileSync(join(depsDir, LOCK_FILE), "utf-8")) as {
      pid?: number;
      time?: number;
    };
    if (typeof raw.pid !== "number" || typeof raw.time !== "number") {
      return null;
    }
    if (Date.now() - raw.time > LOCK_STALE_MS) return null;
    return raw.pid;
  } catch {
    return null;
  }
}

/**
 * Atomically acquire the lock with O_EXCL (`flag: "wx"`) — a plain
 * check-then-write leaves a window where install-foreground and
 * sidecar-self-heal both pass the check. Returns the contending holder PID,
 * or null when the lock was acquired.
 */
function acquireLock(depsDir: string): number | null {
  const payload = JSON.stringify({ pid: process.pid, time: Date.now() });
  const lockPath = join(depsDir, LOCK_FILE);
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(lockPath, payload, { flag: "wx" });
      return null; // acquired
    } catch {
      const holder = lockHolder(depsDir);
      if (holder !== null) return holder; // live contention
      // Stale/unreadable lock — remove and retry the exclusive create once
      try {
        unlinkSync(lockPath);
      } catch {
        /* raced with another remover */
      }
    }
  }
  return lockHolder(depsDir) ?? -1;
}

function releaseLock(depsDir: string): void {
  try {
    unlinkSync(join(depsDir, LOCK_FILE));
  } catch {
    /* already gone */
  }
}

// ─── Setup ───────────────────────────────────────────────────────────────────

const V3_BACKOFF_LINES = [
  "",
  "@huggingface/transformers: MISSING (required for vector search) — a recent",
  "attempt failed and is backing off. Retry now: sentinal memory setup --force",
];

/**
 * Provision the deps dir, bundle transformers for compiled binaries, and
 * verify native deps resolve afterwards. Fast no-op when already
 * provisioned (runs on every install/update). Concurrency-safe via a
 * PID lockfile — install foreground and sidecar self-heal can race.
 * Report style mirrors `sentinal memory repair`.
 */
export async function runMemorySetup(
  opts: MemorySetupOptions = {},
): Promise<MemorySetupResult> {
  const depsDir = opts.depsDir ?? DEPS_DIR;
  const spawner = opts.spawner ?? defaultSpawner;
  const statusFn = opts.statusFn ?? nativeDepsStatus;
  const platformName = opts.platformName ?? platform();
  const sqliteLoader = opts.sqliteLoader ?? loadCustomSqlite;
  const bundleBuilder = opts.bundleBuilder ?? buildTransformersBundle;
  const bundleFreshFn = opts.bundleFreshFn ?? isBundleFresh;
  const v3SatisfiedFn =
    opts.v3SatisfiedFn ??
    ((dir: string) =>
      isV3BundleFresh(dir) ||
      (!opts.forceV3 && v3BackoffRemaining(dir, Date.now()) !== null));
  const v3Provisioner = opts.v3Provisioner ?? provisionTransformersV3;
  const v3FreshFn = opts.v3FreshFn ?? isV3BundleFresh;

  const lines: string[] = ["Memory Setup", "============", ""];
  lines.push(`Deps dir: ${depsDir}`);

  mkdirSync(depsDir, { recursive: true });

  // 0a. Fast no-op: everything resolves and the bundle matches the
  // installed version — auto-setup runs on every install/update, so the
  // common case must cost milliseconds.
  const preStatus = await statusFn({ depsDir });
  const v2Fresh =
    preStatus.transformers && preStatus.sqliteVec && bundleFreshFn(depsDir);
  const v3Satisfied = v3SatisfiedFn(depsDir);
  if (v2Fresh && v3Satisfied) {
    if (v3FreshFn(depsDir)) {
      lines.push("", "Already provisioned — nothing to do.");
      return { ok: true, report: lines.join("\n") };
    }
    lines.push(...V3_BACKOFF_LINES);
    return { ok: false, report: lines.join("\n") };
  }

  // 0b. Concurrency lock — freshness only protects against COMPLETED runs.
  const holder = acquireLock(depsDir);
  if (holder !== null) {
    lines.push("", `Setup already running (pid ${holder}) — skipping.`);
    return { ok: false, report: lines.join("\n") };
  }
  try {
    if (v2Fresh) {
      // Only v3 is stale: never re-run the v2 install.
      const v3ok = await provisionV3();
      return { ok: v3ok, report: lines.join("\n") };
    }
    const result = await provision();
    const v3ok = v3Satisfied ? v3FreshFn(depsDir) : await provisionV3();
    if (!v3ok && v3Satisfied) lines.push(...V3_BACKOFF_LINES);
    return { ok: result.ok && v3ok, report: lines.join("\n") };
  } finally {
    releaseLock(depsDir);
  }

  async function provisionV3(): Promise<boolean> {
    const spawner = opts.spawner;
    const step = await runV3Step(v3Provisioner, {
      depsDir,
      force: opts.forceV3,
      version: readPinnedVersions().transformersV3,
      ...(spawner ? { spawner: (cmd, o) => spawner(cmd, o.cwd, o.env) } : {}),
    });
    lines.push(...step.lines);
    return step.ok;
  }

  async function provision(): Promise<MemorySetupResult> {
    // 1. Provision the deps dir with a private package.json
    writeFileSync(
      join(depsDir, "package.json"),
      JSON.stringify({ private: true }, null, 2) + "\n",
    );

    // 2. Install pinned packages (bun preferred, npm fallback)
    const versions = readPinnedVersions();
    const packages = [
      pinned("sqlite-vec", versions.sqliteVec),
      pinned("@xenova/transformers", versions.transformers),
    ];

    const attempt = runInstall(spawner, depsDir, packages);
    if (attempt.installer === null) {
      lines.push(
        "",
        "Install failed: neither bun nor npm was found on PATH.",
        "Install bun (https://bun.sh) or npm, then re-run: sentinal memory setup",
      );
      return { ok: false, report: lines.join("\n") };
    }

    lines.push(`Installer: ${attempt.installer}`);
    if (attempt.exitCode !== 0) {
      lines.push(
        "",
        `Install failed: ${attempt.installer} exited with code ${attempt.exitCode}.`,
        "Fix the error above and re-run: sentinal memory setup",
      );
      return { ok: false, report: lines.join("\n") };
    }

    // 2b. Bundle transformers for compiled binaries (spike-proven recipe).
    // Runs BEFORE status verification so the bundle path resolves below.
    try {
      const bundleResult = await bundleBuilder({
        depsDir,
        spawner: (cmd, o) => spawner(cmd, o?.cwd ?? depsDir),
      });
      if (bundleResult.report.length) {
        lines.push("", ...bundleResult.report);
      }
    } catch (e) {
      lines.push("", `Bundling error: ${(e as Error).message}`);
    }

    // 3. Verify the deps actually resolve now
    const status = await statusFn({ depsDir });
    lines.push(
      "",
      `@xenova/transformers: ${status.transformers ? "OK" : "MISSING (legacy, unused)"}`,
      `sqlite-vec:           ${status.sqliteVec ? "OK" : "MISSING"}`,
    );
    if (status.errors?.length) {
      lines.push("", "Resolution details:");
      for (const err of status.errors) lines.push(`  - ${err}`);
    }

    // 4. macOS needs Homebrew SQLite for extension loading
    if (platformName === "darwin" && !sqliteLoader()) {
      lines.push(
        "",
        "Homebrew SQLite not found — vector search on macOS requires it:",
        "  brew install sqlite",
      );
    }

    // Phase 10: the embedder runs on v3 (checked by the caller); v2
    // (@xenova/transformers) is legacy and no longer required.
    const ok = status.sqliteVec;
    lines.push(
      "",
      ok
        ? "sqlite-vec ready. Restart the sidecar to enable vector search."
        : `Setup incomplete — native deps still unavailable. ${SETUP_HINT}`,
    );

    return { ok, report: lines.join("\n") };
  }
}
