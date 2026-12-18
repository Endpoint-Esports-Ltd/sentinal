/**
 * Dashboard Server Lifecycle Manager
 *
 * Manages the dashboard server process via PID file.
 * Supports start detection, stop, and stale PID cleanup.
 */

import { join } from "node:path";
import { readFileSync, writeFileSync, unlinkSync, existsSync } from "node:fs";
import { getSentinalHome } from "../memory/db-path.js";
import { logDashboard } from "../utils/file-log.js";

const PID_FILE = "server.pid";

/** `$SENTINAL_HOME/server.pid` (D2 seam — defaults to `~/.sentinal/server.pid`). */
export function getPidFilePath(): string {
  return join(getSentinalHome(), PID_FILE);
}

export function writePidFile(pid: number): void {
  writeFileSync(getPidFilePath(), String(pid), "utf-8");
}

export function readPidFile(): number | null {
  const path = getPidFilePath();
  if (!existsSync(path)) return null;
  try {
    const content = readFileSync(path, "utf-8").trim();
    const pid = parseInt(content, 10);
    return Number.isNaN(pid) ? null : pid;
  } catch {
    return null;
  }
}

export function removePidFile(): void {
  try {
    unlinkSync(getPidFilePath());
  } catch {
    // File may not exist — that's fine
  }
}

/**
 * Check if a process with the given PID is alive.
 * Uses `kill(pid, 0)` which doesn't send a signal but checks existence.
 */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/**
 * Check if the dashboard server is currently running.
 * Handles stale PID files (process no longer exists).
 */
export function isServerRunning(): boolean {
  const pid = readPidFile();
  if (pid === null) return false;

  if (isProcessAlive(pid)) return true;

  // Stale PID file — process is gone, clean up
  removePidFile();
  return false;
}

/**
 * Auto-start the dashboard server if not already running.
 * If running but version mismatches (stale binary), restart it.
 * Spawns `sentinal serve` as a detached background process.
 * Non-fatal — dashboard is supplementary.
 */
export async function autoStartDashboard(
  currentVersion?: string,
): Promise<void> {
  if (isServerRunning()) {
    // Check version match if current version is known
    if (currentVersion) {
      try {
        const resp = await fetch("http://127.0.0.1:41778/api/health", {
          signal: AbortSignal.timeout(1000),
        });
        if (resp.ok) {
          const data = (await resp.json()) as { version?: string };
          if (data.version && data.version !== currentVersion) {
            // Version mismatch — restart with new binary
            logDashboard(
              `dashboard: version mismatch (running=${data.version} current=${currentVersion}) — restarting`,
            );
            stopServer();
            // Small delay to allow port release
            await new Promise((r) => setTimeout(r, 200));
          } else {
            logDashboard("dashboard: already running — skipping spawn");
            return; // Running and up-to-date
          }
        }
      } catch {
        logDashboard(
          "dashboard: already running — skipping spawn (health check failed)",
        );
        return; // Can't reach — assume it's fine
      }
    } else {
      logDashboard("dashboard: already running — skipping spawn");
      return; // Running, no version to check
    }
  }

  try {
    const cmd = findSentinalCmd();
    if (!cmd) {
      logDashboard("dashboard: spawn skipped — sentinal binary not found");
      return;
    }
    Bun.spawn([...cmd, "serve"], {
      stdio: ["ignore", "ignore", "ignore"],
    }).unref();
    logDashboard("dashboard: spawned");
  } catch (err) {
    // Non-fatal — dashboard is supplementary
    logDashboard(
      `dashboard: spawn failed — ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

/**
 * Find the sentinal CLI as a spawn-ready command array.
 * Installed binary: ["$SENTINAL_HOME/bin/sentinal"]
 * Running as a compiled binary (argv[1] in Bun's `/$bunfs/`): [execPath]
 * Source/dev mode: ["bun", "/path/to/src/cli/index.ts"]
 *
 * The compiled case matters outside an install (a downloaded release, the
 * pre-release gate's sandbox, a dev `dist/` build): `__dirname` is baked in
 * at BUILD time, so the source fallback named a path on the build machine —
 * missing for CI binaries (no sidecar autostart), the repo's own source for
 * local builds. Same convention as `sidecar restart` and `serve`.
 */
export function findSentinalCmd(
  opts: { argv1?: string; execPath?: string } = {},
): string[] | null {
  const binPath = join(getSentinalHome(), "bin", "sentinal");
  if (existsSync(binPath)) return [binPath];

  const argv1 = opts.argv1 ?? process.argv[1] ?? "";
  if (argv1.startsWith("/$bunfs/")) return [opts.execPath ?? process.execPath];

  // Fallback to src CLI (development mode — needs bun to run .ts)
  try {
    const srcPath = join(__dirname, "..", "cli", "index.ts");
    if (existsSync(srcPath)) return ["bun", srcPath];
  } catch {
    // __dirname may not be available in all contexts
  }

  return null;
}

// ─── Startup Decision Helper ─────────────────────────────────────────────────

/** Shape returned by the health probe. Null means unreachable. */
export interface DashboardHealthData {
  version?: string;
  pid?: number;
  [key: string]: unknown;
}

export type ServeStartupAction =
  | { action: "start" }
  | { action: "exit"; reason: string }
  | { action: "takeover"; pid: number; runningVersion: string }
  | { action: "takeover-no-pid"; runningVersion: string };

export interface DecideServeStartupOptions {
  currentVersion: string;
  /** Injectable probe fn — defaults to a real HTTP fetch. */
  probeFn?: () => Promise<DashboardHealthData | null>;
  /**
   * Injectable pid-file reader — returns the dashboard pid from
   * ~/.sentinal/server.pid IF that process is alive, else null.
   * Fallback for pre-1.31 dashboards whose /api/health lacks a pid field.
   */
  pidFileReadFn?: () => number | null;
}

/** Default pid-file fallback: read server.pid and verify the process is alive. */
function readLivePidFromFile(): number | null {
  const pid = readPidFile();
  if (!pid) return null;
  try {
    process.kill(pid, 0);
    return pid;
  } catch {
    return null; // stale pid file
  }
}

/**
 * Probe the running dashboard's /api/health endpoint.
 * Returns null on any network error (not running).
 */
async function probeDashboardHealth(): Promise<DashboardHealthData | null> {
  try {
    const resp = await fetch("http://127.0.0.1:41778/api/health", {
      signal: AbortSignal.timeout(1000),
    });
    if (!resp.ok) return null;
    return (await resp.json()) as DashboardHealthData;
  } catch {
    return null;
  }
}

/**
 * Decide what `sentinal serve` should do at startup based on health probe:
 * - "start"          — nothing running, proceed normally
 * - "exit"           — same version already live, exit 0 (optionally repair pid file)
 * - "takeover"       — older version live and pid known, send SIGTERM then start
 * - "takeover-no-pid"— older version live but pid unknown (pre-1.30.1 health)
 */
export async function decideServeStartup(
  opts: DecideServeStartupOptions,
): Promise<ServeStartupAction> {
  const probe = opts.probeFn ?? probeDashboardHealth;
  let health: DashboardHealthData | null;
  try {
    health = await probe();
  } catch {
    health = null;
  }

  if (!health) return { action: "start" };

  const { version: runningVersion, pid: runningPid } = health;

  // No version in response — treat as "start" (unknown dashboard, let it try to bind)
  if (!runningVersion) return { action: "start" };

  if (runningVersion === opts.currentVersion) {
    return {
      action: "exit",
      reason: `dashboard already running pid=${runningPid ?? "unknown"} version=${runningVersion}`,
    };
  }

  // Version mismatch — need to take over
  if (typeof runningPid === "number" && runningPid > 0) {
    return { action: "takeover", pid: runningPid, runningVersion };
  }

  // Pre-1.31 dashboards don't report pid in /api/health — fall back to the
  // pid file (validated for liveness) before giving up.
  try {
    const filePid = (opts.pidFileReadFn ?? readLivePidFromFile)();
    if (typeof filePid === "number" && filePid > 0) {
      return { action: "takeover", pid: filePid, runningVersion };
    }
  } catch {
    /* fall through to takeover-no-pid */
  }

  return { action: "takeover-no-pid", runningVersion };
}

export interface WaitForDashboardOptions {
  expectedVersion: string;
  /** Injectable probe — defaults to the real /api/health fetch. */
  probeFn?: () => Promise<DashboardHealthData | null>;
  /** Returns the child's exit code when it has died, else null/undefined. */
  shouldAbort?: () => number | null | undefined;
  timeoutMs?: number;
  intervalMs?: number;
}

export type WaitForDashboardResult =
  { ok: true; pid?: number } | { ok: false; reason: string };

/**
 * Poll the dashboard health endpoint until it reports `expectedVersion`.
 * Used by `serve --background` so it only claims success when the dashboard
 * is ACTUALLY serving at the right version — previously it printed
 * "Dashboard started" unconditionally even when the child exited 1.
 */
export async function waitForDashboardHealthy(
  opts: WaitForDashboardOptions,
): Promise<WaitForDashboardResult> {
  const probe = opts.probeFn ?? probeDashboardHealth;
  const timeoutMs = opts.timeoutMs ?? 5000;
  const intervalMs = opts.intervalMs ?? 250;
  const deadline = Date.now() + timeoutMs;
  let lastSeen: string | null = null;

  while (Date.now() < deadline) {
    const exitCode = opts.shouldAbort?.();
    if (exitCode !== null && exitCode !== undefined) {
      // Child died — one final probe: it may have exited 0 because the
      // dashboard was already running at the right version ("exit" action).
      const final = await probe().catch(() => null);
      if (final?.version === opts.expectedVersion) {
        return { ok: true, pid: final.pid };
      }
      return {
        ok: false,
        reason: `dashboard process exited with code ${exitCode} before becoming healthy`,
      };
    }

    const health = await probe().catch(() => null);
    if (health?.version === opts.expectedVersion) {
      return { ok: true, pid: health.pid };
    }
    if (health?.version) lastSeen = health.version;

    await new Promise((r) => setTimeout(r, intervalMs));
  }

  return {
    ok: false,
    reason: lastSeen
      ? `timed out — a dashboard is responding but at version ${lastSeen}, expected ${opts.expectedVersion}`
      : `timed out — no healthy dashboard at expected version ${opts.expectedVersion}`,
  };
}

/** @deprecated Use findSentinalCmd() instead */
export function findSentinalBin(): string | null {
  const cmd = findSentinalCmd();
  return cmd ? cmd[cmd.length - 1] : null;
}

/**
 * Stop the dashboard server by sending SIGTERM to the PID.
 * Returns true if the server was running and was stopped.
 */
export function stopServer(): boolean {
  const pid = readPidFile();
  if (pid === null) {
    logDashboard("dashboard: stop skipped — no pid file");
    return false;
  }

  if (!isProcessAlive(pid)) {
    removePidFile();
    logDashboard(`dashboard: stop skipped — stale pid ${pid} cleaned`);
    return false;
  }

  try {
    process.kill(pid, "SIGTERM");
    removePidFile();
    logDashboard(`dashboard: stopped pid=${pid}`);
    return true;
  } catch {
    removePidFile();
    logDashboard(`dashboard: stop failed for pid=${pid} (already gone?)`);
    return false;
  }
}
