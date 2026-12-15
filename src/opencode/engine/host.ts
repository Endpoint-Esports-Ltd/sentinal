/**
 * Host-neutral engine types.
 *
 * The engine is shared by the OpenCode V1 hook adapter and the native V2
 * plugin adapter. Nothing here may name either host's objects: each adapter
 * maps its own payloads onto these normalized shapes, and implements
 * `EngineHost` over its own API.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import type { SessionMessage } from "../../sessions/token-usage.js";
import { logToFile, PLUGIN_LOG_FILE } from "../../utils/file-log.js";

export type { SessionMessage };

export type LogLevel = "debug" | "info" | "warn" | "error";

/** A session as listed by the host (used for liveness). */
export interface HostSession {
  id: string;
  /** Last activity, epoch ms, when the host reports it. */
  updatedAt?: number;
  /** Parent session id for subagents, when known. */
  parentID?: string | null;
}

/** What the engine needs from the host OpenCode. */
export interface EngineHost {
  /** User/host-visible log line (V1: the TUI log; V2: the plugin debug log). */
  log(level: LogLevel, message: string): void | Promise<void>;
  /** A session's messages (token usage), or null when unavailable. */
  sessionMessages(sessionID: string): Promise<SessionMessage[] | null>;
  /** The host's sessions, or null when unavailable. Optional. */
  listSessions?(): Promise<HostSession[] | null>;
  /**
   * Deliver text to the model in `sessionID` (V2: synthetic input). Resolves
   * true when delivered. Optional — V1 has no equivalent.
   */
  notifyModel?(sessionID: string, text: string): Promise<boolean>;
}

/** A tool about to run. `args` may be rewritten by the engine. */
export interface ToolCall {
  tool: string;
  sessionID: string;
  callID?: string;
  args: Record<string, unknown>;
}

/** A tool that completed (including a shell that exited non-zero). */
export interface ToolResult {
  tool: string;
  sessionID: string;
  callID?: string;
  args: Record<string, unknown>;
  output: string;
  metadata: Record<string, unknown>;
  /** Shell exit code, read by the adapter; absent when unknown. */
  exitCode?: number;
}

/** A tool that threw (edit mismatch, missing file, schema error, rejection). */
export interface ToolFailure {
  tool: string;
  sessionID: string;
  /** De-duplication key (V1: message part id; V2: call id). */
  partID: string;
  error: string;
  input: Record<string, unknown>;
  /** True when the user interrupted the tool. */
  interrupted: boolean;
}

/** Append a line to `$SENTINAL_HOME/plugin.debug.log`. Never throws. */
export function debugLog(message: string): void {
  try {
    logToFile(PLUGIN_LOG_FILE, message);
  } catch {
    /* logging must never break a hook */
  }
}

/** `e.message` for an Error, else `String(e)`. */
export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
