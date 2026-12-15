/**
 * Engine — tool-failure capture, plus the pieces the tool pipeline shares
 * (deps shape, project noting, capture keys, observation sending).
 *
 * Moved from the V1 plugin (`failureInputFromPart`, `failureObservation`,
 * `captureFailedPart`; D2/D3 of 2026-09-24-orca-support-followups). Two
 * sources, never overlapping:
 *   • a shell that exits non-zero completes normally and reaches `afterTool`
 *     with `ToolResult.exitCode` (see `tool-after.ts`);
 *   • a tool that THROWS reaches `captureToolFailure` (V1: the
 *     `message.part.updated` event; V2: `execute.after` with status "error").
 * ⛔ Only title/content (redacted by the sidecar) may carry error text —
 * metadata and tags hold the signature, tool name and exit code only.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import type { SidecarClient } from "../../sidecar/client.js";
import {
  ObservationQueue,
  type QueuedObservation,
} from "../../sidecar/observation-queue.js";
import {
  classifyToolFailure,
  type ToolFailureInput,
} from "../../memory/tool-failure.js";
import {
  resolveFileProject,
  type FileProject,
  type SessionRoots,
} from "../../project/file-project.js";
import {
  captureProject,
  type CaptureEvent,
  type CaptureProject,
} from "../../project/capture-project.js";
import {
  debugLog,
  errorMessage,
  type LogLevel,
  type ToolFailure,
} from "./host.js";
import type { LifecycleDeps } from "./lifecycle.js";
import { rememberFailurePart, type SessionState } from "./state.js";

// ─── Shared tool-pipeline deps ───────────────────────────────────────────────

/** Lifecycle deps (`{sidecar, host, roots, registry, instance}`), narrower sidecar. */
export type ToolDeps<S> = Omit<LifecycleDeps, "sidecar" | "processes"> & {
  sidecar: S | null;
};

/** The sidecar calls failure capture makes. */
export type ToolFailureSidecar = Pick<SidecarClient, "addObservation">;

/** Shell-like tools (V1 vocabulary; `shell` kept for safety). */
export const BASH_TOOLS = ["bash", "shell", "terminal"];

/** The session's two roots (identity = storage key, workspace = checkout). */
export function sessionRootsOf(
  deps: Pick<LifecycleDeps, "roots">,
): SessionRoots {
  return { identity: deps.roots.identity, workspace: deps.roots.workspace };
}

/** Record a foreign project as touched (its RED rows pause autocontinue). */
export function noteProject(
  state: SessionState,
  p: { identity: string; foreign: boolean },
): void {
  if (p.foreign) state.touchedProjects.add(p.identity);
}

/** The FILE's project; a foreign one is noted as touched. */
export function fileProjectFor(
  deps: Pick<LifecycleDeps, "roots">,
  state: SessionState,
  path: string,
): FileProject {
  const p = resolveFileProject(path, sessionRootsOf(deps));
  noteProject(state, p);
  return p;
}

/** Storage key of an auto-captured observation (file → cwd → session). */
export function captureKeyFor(
  deps: Pick<LifecycleDeps, "roots">,
  state: SessionState,
  event: CaptureEvent,
): CaptureProject {
  const key = captureProject(event, sessionRootsOf(deps));
  noteProject(state, { identity: key.projectPath, foreign: key.foreign });
  return key;
}

/** Log through the host; a failing host log is ignored. */
export async function hostLog(
  deps: Pick<LifecycleDeps, "host">,
  level: LogLevel,
  message: string,
): Promise<void> {
  try {
    await deps.host.log(level, message);
  } catch {
    /* host log unavailable */
  }
}

/** Send via the sidecar; fall back to the offline queue. Never throws. */
export async function sendObservation(
  sidecar: ToolFailureSidecar | null,
  payload: QueuedObservation,
): Promise<void> {
  if (sidecar) {
    try {
      await sidecar.addObservation(payload);
      return;
    } catch {
      /* fall through to the queue */
    }
  }
  try {
    ObservationQueue.enqueue(payload, debugLog);
  } catch (e) {
    debugLog(`observation enqueue failed: ${errorMessage(e)}`);
  }
}

// ─── Failure classification ──────────────────────────────────────────────────

/**
 * The user's own permission decisions arrive as tool errors, but they are
 * choices, not failures — never remember them.
 */
export const USER_PERMISSION_DECISIONS = [
  "The user rejected permission to use this specific tool call",
  "The user has specified a rule which prevents you from using this specific tool call",
];

/**
 * Map a thrown tool failure onto the classifier input, or null when it is not
 * capturable (no tool, blank error, interrupt, permission choice, guard text).
 */
export function failureInputFrom(
  failure: ToolFailure,
): ToolFailureInput | null {
  if (typeof failure.tool !== "string" || failure.tool === "") return null;
  const error = failure.error;
  if (typeof error !== "string" || error.trim() === "") return null;
  if (failure.interrupted === true) return null;
  const head = error.trimStart();
  if (USER_PERMISSION_DECISIONS.some((p) => head.startsWith(p))) return null;
  if (head.startsWith("[Sentinal")) return null;

  const input = failure.input ?? {};
  const pick = (...keys: string[]): string | undefined => {
    for (const k of keys) {
      const v = input[k];
      if (typeof v === "string" && v.trim() !== "") return v;
    }
    return undefined;
  };
  return {
    toolName: failure.tool,
    command: pick("command"),
    filePath: pick("filePath", "file_path", "path"),
    error,
  };
}

export type FailurePayload = QueuedObservation & {
  tags: string[];
  metadata: Record<string, unknown>;
};

/** Build the `error` observation payload from a capturing classification. */
export function failureObservation(
  sessionId: string,
  key: CaptureProject,
  failure: ToolFailureInput,
): FailurePayload | null {
  const c = classifyToolFailure(failure);
  if (!c.capture) return null;
  return {
    sessionId,
    projectPath: key.projectPath,
    type: "error",
    title: c.title,
    content: c.content,
    ...(failure.filePath ? { filePaths: [failure.filePath] } : {}),
    tags: c.tags,
    metadata: {
      source: "auto-capture-failure",
      signature: c.signature,
      toolName: failure.toolName,
      ...(key.sessionProject !== undefined
        ? { sessionProject: key.sessionProject }
        : {}),
      ...(c.exitCode !== undefined ? { exitCode: c.exitCode } : {}),
    },
  };
}

/** OpenCode appends this block to a bash output when the user aborts it. */
const SHELL_METADATA_RE = /\n*<shell_metadata>[\s\S]*?<\/shell_metadata>\s*$/;
const SHELL_ABORT_RE =
  /<shell_metadata>[\s\S]*User aborted the command[\s\S]*<\/shell_metadata>\s*$/;

/**
 * The `error` observation for a shell that exited non-zero (the sidecar
 * de-duplicates by signature), or null for exit 0 / a non-capturing
 * classification. An aborted command carries an abort marker — skipped.
 * Never throws.
 */
export function shellFailureObservation(
  sessionId: string,
  key: CaptureProject,
  run: { tool: string; command?: string; output: string; exitCode: number },
): FailurePayload | null {
  if (run.exitCode === 0) return null;
  try {
    return failureObservation(sessionId, key, {
      toolName: run.tool,
      command: run.command,
      error: run.output.replace(SHELL_METADATA_RE, ""),
      exitCode: run.exitCode,
      interrupted: SHELL_ABORT_RE.test(run.output),
    });
  } catch (e) {
    debugLog(`bash failure capture failed: ${errorMessage(e)}`);
    return null;
  }
}

// ─── Capture ─────────────────────────────────────────────────────────────────

/**
 * Capture a thrown tool failure, de-duplicated per session by `partID`
 * (⛔ never a provider call id). Resolves true when an observation was sent
 * (or queued). Never throws.
 */
export async function captureToolFailure(
  deps: ToolDeps<ToolFailureSidecar>,
  failure: ToolFailure,
): Promise<boolean> {
  try {
    if (typeof failure.partID !== "string" || failure.partID === "")
      return false;
    const sessionID = failure.sessionID || `opencode-${Date.now()}`;
    const state = deps.registry.get(sessionID);
    if (!rememberFailurePart(state, failure.partID)) return false;
    const input = failureInputFrom(failure);
    if (!input) return false;
    const payload = failureObservation(
      sessionID,
      captureKeyFor(deps, state, {
        filePath: input.filePath,
        command: input.command,
      }),
      input,
    );
    if (!payload) return false;
    await sendObservation(deps.sidecar, payload);
    return true;
  } catch (e) {
    debugLog(`tool failure capture failed: ${errorMessage(e)}`);
    return false;
  }
}
