/**
 * Engine session lifecycle — create, adopt (eager → real id), delete.
 *
 * Moved from the V1 plugin's `event` handler (`session.created`,
 * `session.updated`, `session.deleted`). The eager placeholder id is V1-only:
 * the V1 adapter expresses it as `onSessionAdopted(previousID, realID)` (or
 * `onSessionCreated(..., {previousID})`); V2 only ever passes real ids.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { SidecarClient } from "../../sidecar/client.js";
import { ObservationQueue } from "../../sidecar/observation-queue.js";
import { getSidecarPidPath } from "../../sidecar/paths.js";
import { getPidFilePath } from "../../dashboard/lifecycle.js";
import { findActivePlan } from "../../spec/detect.js";
import { processInstructionsLoaded } from "../../hooks/instructions-loaded.js";
import { processTaskCreated } from "../../hooks/task-created.js";
import { disposePlugin } from "../plugin-dispose.js";
import { checkSessionConflict, type PluginRoots } from "./helpers.js";
import { debugLog, errorMessage, type EngineHost } from "./host.js";
import type {
  CompactState,
  InstanceState,
  SessionRegistry,
  SessionState,
} from "./state.js";

/** The sidecar calls the lifecycle makes. */
export type LifecycleSidecar = Pick<
  SidecarClient,
  | "createSession"
  | "endSession"
  | "getActiveSessions"
  | "restoreContext"
  | "addObservation"
>;

/** Shared-process controls (overridable in tests). */
export interface ProcessControls {
  stopDashboard(): void;
  stopSidecar(): void;
}

export interface LifecycleDeps {
  sidecar: LifecycleSidecar | null;
  host: EngineHost;
  roots: PluginRoots;
  registry: SessionRegistry;
  instance: InstanceState;
  /** Defaults to `defaultProcessControls`. */
  processes?: ProcessControls;
}

/** A session as reported by the host. */
export interface SessionInfo {
  sessionID: string;
  /** Parent session id → this is a subagent session. */
  parentID?: string | null;
  title?: string;
}

// ─── Shared processes ────────────────────────────────────────────────────────

function stopProcess(pidPath: string): void {
  if (!existsSync(pidPath)) return;
  try {
    const pid = parseInt(readFileSync(pidPath, "utf-8").trim(), 10);
    if (!Number.isNaN(pid)) process.kill(pid, "SIGTERM");
    unlinkSync(pidPath);
  } catch {
    /* ignore */
  }
}

/** SIGTERM the dashboard (pid path resolved at call time, SENTINAL_HOME-aware). */
export function stopDashboard(): void {
  debugLog("stopDashboard: sending SIGTERM to dashboard");
  stopProcess(getPidFilePath());
}

/** SIGTERM the sidecar (pid path resolved at call time). */
export function stopSidecar(): void {
  stopProcess(getSidecarPidPath());
}

export const defaultProcessControls: ProcessControls = {
  stopDashboard,
  stopSidecar,
};

// ─── Helpers ─────────────────────────────────────────────────────────────────

/** Create (or re-adopt) a sidecar session under the canonical identity. */
export async function registerSidecarSession(
  deps: LifecycleDeps,
  sessionID: string,
): Promise<void> {
  if (!deps.sidecar) return;
  await deps.sidecar.createSession({
    id: sessionID,
    projectPath: deps.roots.identity,
    assistant: "opencode",
  });
}

/** Drain queued observations once (instance-wide guard). Never throws. */
export async function drainObservationQueue(
  deps: LifecycleDeps,
  reason: string,
): Promise<void> {
  const sidecar = deps.sidecar;
  if (!sidecar || deps.instance.draining) return;
  if (ObservationQueue.pending() <= 0) return;
  deps.instance.draining = true;
  try {
    const r = await ObservationQueue.drain(async (obs) => {
      await sidecar.addObservation(obs);
    }, debugLog);
    if (r.sent > 0)
      debugLog(`drained ${r.sent} queued observations on ${reason}`);
  } catch (e) {
    debugLog(`queue drain failed: ${errorMessage(e)}`);
  }
  deps.instance.draining = false;
}

async function hostLog(
  deps: LifecycleDeps,
  level: "info" | "warn",
  message: string,
): Promise<void> {
  try {
    await deps.host.log(level, message);
  } catch {
    /* host log unavailable */
  }
}

// ─── Created ─────────────────────────────────────────────────────────────────

/**
 * A session started. With `previousID` (V1: the eager placeholder or the
 * instance's previous session) that session is ended first and its state is
 * moved to the new id.
 */
export async function onSessionCreated(
  deps: LifecycleDeps,
  info: SessionInfo,
  opts: { previousID?: string | null } = {},
): Promise<SessionState> {
  const { sidecar, roots } = deps;
  const sessionID = info.sessionID;
  const previousID = opts.previousID ?? null;
  debugLog(
    `session.created: ${sessionID}${previousID ? ` (replacing ${previousID})` : ""}`,
  );
  if (previousID && previousID !== sessionID)
    deps.registry.rename(previousID, sessionID);
  const state = deps.registry.get(sessionID);
  state.isSubagent = !!info.parentID;

  try {
    if (sidecar) {
      if (previousID && previousID !== sessionID) {
        await sidecar.endSession(previousID, { notification: false });
      }
      await registerSidecarSession(deps, sessionID);
    }
    debugLog(`Session inserted: ${sessionID}`);
  } catch (e) {
    debugLog(`insertSession failed: ${errorMessage(e)}`);
  }

  await drainObservationQueue(deps, "session.created");

  // Restore memory context and persist it to compact-state.json for
  // compaction pickup (skipped without a writable root). The host log is not
  // the model's context; memory reaches the model through compaction.
  try {
    if (sidecar) {
      const restored = await sidecar.restoreContext(
        roots.identity,
        undefined,
        roots.workspace,
      );
      if (restored.hasMemory && restored.markdown) {
        await hostLog(deps, "info", restored.markdown);
        if (roots.root) {
          const stDir = join(roots.root, ".sentinal");
          mkdirSync(stDir, { recursive: true });
          const activePlanInfo = findActivePlan(roots.workspace);
          const compactState: CompactState = {
            activePlan: activePlanInfo?.filePath ?? null,
            memoryContext: restored.markdown,
            timestamp: new Date().toISOString(),
            cwd: roots.root,
          };
          writeFileSync(
            join(stDir, "compact-state.json"),
            JSON.stringify(compactState, null, 2),
          );
        }
      }
    }
  } catch (e) {
    debugLog(`restoreContext failed: ${errorMessage(e)}`);
  }

  // Conflicting sessions on the same project.
  if (sidecar) {
    const conflictMsg = await checkSessionConflict(
      sidecar,
      sessionID,
      roots.identity,
    );
    if (conflictMsg) await hostLog(deps, "warn", conflictMsg);
  }

  // OC parity: InstructionsLoaded — record CLAUDE.md / AGENTS.md if present.
  const ws = roots.workspace;
  const instructionsFile = existsSync(join(ws, "CLAUDE.md"))
    ? join(ws, "CLAUDE.md")
    : existsSync(join(ws, "AGENTS.md"))
      ? join(ws, "AGENTS.md")
      : null;
  if (instructionsFile) {
    void processInstructionsLoaded({
      session_id: sessionID,
      transcript_path: "",
      cwd: ws,
      permission_mode: "default",
      hook_event_name: "InstructionsLoaded",
      file_path: instructionsFile,
      memory_type: "Project",
      load_reason: "session_start",
    }).catch(() => {
      /* non-fatal */
    });
  }

  // OC parity: TaskCreated — a subagent session notifies the dashboard.
  if (state.isSubagent) {
    void processTaskCreated({
      session_id: sessionID,
      transcript_path: "",
      cwd: ws,
      permission_mode: "default",
      hook_event_name: "TaskCreated",
      task_id: sessionID,
      task_subject: info.title ?? "Subagent task",
    }).catch(() => {
      /* non-fatal */
    });
  }

  // Restore spec plan state from a previous compaction.
  const stateFile = roots.root
    ? join(roots.root, ".sentinal", "compact-state.json")
    : null;
  if (stateFile && existsSync(stateFile)) {
    try {
      const saved: CompactState = JSON.parse(readFileSync(stateFile, "utf-8"));
      if (saved.activePlan && existsSync(saved.activePlan)) {
        await hostLog(
          deps,
          "info",
          `[Sentinal] Session restored. Active plan: ${saved.activePlan}\nResume with: /spec ${saved.activePlan}`,
        );
      }
    } catch {
      /* ignore */
    }
  }

  return state;
}

// ─── Adopted ─────────────────────────────────────────────────────────────────

/**
 * Replace an eager placeholder session with the real id (V1 `session.updated`
 * when `session.created` never fired, e.g. `opencode -s <id>`).
 */
export async function onSessionAdopted(
  deps: LifecycleDeps,
  previousID: string,
  realID: string,
): Promise<SessionState> {
  if (previousID === realID) return deps.registry.get(realID);
  debugLog(
    `session.updated: adopted real session ID ${realID} (replacing eager ${previousID})`,
  );
  const state =
    deps.registry.rename(previousID, realID) ?? deps.registry.get(realID);
  const sidecar = deps.sidecar;
  if (sidecar) {
    try {
      await sidecar.endSession(previousID, { notification: false });
    } catch (e) {
      debugLog(`end eager session failed: ${errorMessage(e)}`);
    }
    // Create (or re-adopt) the real session — may exist from a prior instance.
    try {
      await registerSidecarSession(deps, realID);
    } catch (e) {
      debugLog(
        `create real session failed (may already exist): ${errorMessage(e)}`,
      );
    }
  }
  return state;
}

// ─── Deleted ─────────────────────────────────────────────────────────────────

/**
 * A session was deleted: end it, and stop the shared sidecar/dashboard only
 * when no active session remains (`disposePlugin`). Drops its state.
 */
export async function onSessionDeleted(
  deps: LifecycleDeps,
  sessionID: string,
): Promise<void> {
  const sidecar = deps.sidecar;
  const processes = deps.processes ?? defaultProcessControls;
  if (sidecar) {
    await disposePlugin({
      sessionId: sessionID,
      endSession: (id) => sidecar.endSession(id, { notification: true }),
      getActiveSessions: () => sidecar.getActiveSessions(),
      stopDashboard: () => processes.stopDashboard(),
      stopSidecar: () => processes.stopSidecar(),
      log: debugLog,
    });
    debugLog(`Session ended: ${sessionID}`);
  }
  if (deps.roots.root) {
    const bufferPath = join(deps.roots.root, ".sentinal", "event-buffer.json");
    try {
      if (existsSync(bufferPath)) unlinkSync(bufferPath);
    } catch {
      /* non-fatal */
    }
  }
  deps.registry.delete(sessionID);
}
