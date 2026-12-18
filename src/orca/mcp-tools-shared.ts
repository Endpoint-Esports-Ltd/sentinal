/**
 * Shared plumbing for the `orca_*` MCP tools (`mcp-tools.ts`,
 * `mcp-tools-settle.ts`): dependencies, the small in-process state the tools
 * share, and the response format — Markdown for the reader followed by ONE
 * fenced JSON block of the structured result, so skills read ids reliably.
 */

import { z } from "zod";
import { mcpText } from "../mcp/helpers.js";
import type { MemoryStore } from "../memory/store.js";
import type { SidecarClient } from "../sidecar/client.js";
import {
  defaultOrcaRunner,
  withTerminalHandle,
  type OrcaError,
  type OrcaRunner,
} from "./cli.js";
import type { PrewarmClock } from "./dispatch-prewarm.js";
import type { StartTaskResult } from "./dispatch.js";
import type { StallVerdict } from "./stall.js";

export interface OrcaToolsDeps {
  /** ⛔ Deliberately unused — the Orca domain is direct-only (see mcp-tools.ts). */
  client?: SidecarClient | null;
  /** ⛔ Deliberately unused — the Orca domain is direct-only (see mcp-tools.ts). */
  store?: MemoryStore | null;
  /** Default: the real `orca` from PATH. Tests inject a fake. */
  runner?: OrcaRunner;
  /** Default: `process.env`. */
  env?: Record<string, string | undefined>;
  /** Clock for stall ages. */
  now?: () => number;
  /** How long one `orca_start` call may wait before answering `pending`. */
  startBudgetMs?: number;
  /** Tests: an instant clock for the pre-warm readiness poll. */
  prewarmClock?: PrewarmClock;
  /**
   * The coordinator's checkout and the repo's main checkout, which pre-warmed
   * OpenCode workers may read without a prompt. Injected by the server so
   * src/orca stays free of git.
   */
  workerDirs?: () => { coordinator: string; main: string };
  /** Delay before orca_remove_worktree's one retry (default 1500 ms). */
  retryDelayMs?: number;
  /**
   * Veto for `orca_remove_worktree`: refuse the main checkout, the calling
   * session's own checkout, and any worktree Sentinal still holds live. The
   * server injects `guardOrcaWorktreeRemoval` (src/worktree) — src/orca stays
   * free of git and store imports.
   */
  guardWorktreeRemoval?: (
    path: string,
  ) => Promise<{ ok: true } | { ok: false; reason: string }>;
}

export interface VerdictEntry {
  runId: string;
  evidenceId: string;
  verdict: StallVerdict;
}

/** Per-registration (per MCP server process) memory. Lost on restart by design. */
export interface OrcaToolState {
  /** request_id → a `startTask` still running in this process. */
  inflightStarts: Map<string, Promise<StartTaskResult>>;
  /** request_id → a start that finished after its caller got `pending`. */
  finishedStarts: Map<string, StartTaskResult>;
  /** dispatch_id → the latest positive stall verdict (only these authorize a stop). */
  verdicts: Map<string, VerdictEntry>;
  /** delivery_id → run_id, so `orca_ack` needs only the delivery. */
  deliveries: Map<string, string>;
  /**
   * Dispatches this session already released — its record that a worker_done
   * was processed. Orca re-sends an un-acked delivery, so a later orca_wait
   * flags those worker_done rows `replayed` instead of hiding them.
   */
  released: Set<string>;
  /**
   * dispatch_id → ids of its questions seen in orca_wait and not yet answered
   * with orca_reply. While a dispatch has one, Orca's `input` attention for it
   * only repeats the question and is not shown.
   */
  openQuestions: Map<string, Set<string>>;
  /** `<dispatch>:<kind>` attention entries this session already reported (once each). */
  attentionReported: Set<string>;
  /** request_id → the terminal a pre-warmed start created (join/replay reuse it). */
  startTerminals: Map<string, string>;
  /** dispatch_id → the terminal SENTINAL created for it (closed after release). */
  createdTerminals: Map<string, string>;
  /** request_id → the request id of its plain start after a skipped `retry_of`. */
  startSkips: Map<string, string>;
}

export function createOrcaToolState(): OrcaToolState {
  return {
    inflightStarts: new Map(),
    finishedStarts: new Map(),
    verdicts: new Map(),
    deliveries: new Map(),
    released: new Set(),
    attentionReported: new Set(),
    openQuestions: new Map(),
    startTerminals: new Map(),
    createdTerminals: new Map(),
    startSkips: new Map(),
  };
}

/**
 * The `coordinator_handle` parameter every `orca_*` tool takes (issue #20).
 * On OpenCode 2 this server is spawned by the shared `opencode serve
 * --service`, so its own ORCA_TERMINAL_HANDLE is whichever terminal started
 * that service; the caller's shell has the right one.
 */
export const coordinatorHandleField = z
  .string()
  .optional()
  .describe(
    "Your own $ORCA_TERMINAL_HANDLE, read once from your shell (echo $ORCA_TERMINAL_HANDLE) and passed to every orca_* call. Needed on OpenCode 2, whose shared service gives this server another terminal's handle; omit only when your shell has none.",
  );

/**
 * Deps for ONE tool call acting as `handle`: every `orca` the call spawns —
 * however deeply nested — sees `ORCA_TERMINAL_HANDLE=handle`, and `env` reports
 * it, so code reading the handle from `env` agrees. No handle → `deps` as is.
 */
export function coordinatorDeps(
  deps: OrcaToolsDeps,
  handle: string | undefined,
): OrcaToolsDeps {
  const h = handle?.trim();
  if (!h) return deps;
  return {
    ...deps,
    runner: withTerminalHandle(deps.runner ?? defaultOrcaRunner, h),
    env: { ...(deps.env ?? process.env), ORCA_TERMINAL_HANDLE: h },
  };
}

/**
 * `, coordinator_handle: "<h>"` for a call a hint suggests, or "" when the
 * caller gave no handle — so an agent that copies a "Next:" hint verbatim
 * still acts as its own terminal (issue #20 follow-up).
 */
export function handleArg(handle: string | undefined): string {
  const h = handle?.trim();
  return h ? `, coordinator_handle: "${h}"` : "";
}

export function orcaResponse(title: string, lines: string[], data: unknown) {
  return mcpText(
    [
      `## ${title}`,
      "",
      ...lines,
      "",
      "```json",
      JSON.stringify(data, null, 2),
      "```",
    ].join("\n"),
  );
}

export function orcaFailure(
  title: string,
  error: OrcaError,
  extra: Record<string, unknown> = {},
  lines: string[] = [],
) {
  return orcaResponse(
    title,
    [`**Error** ${error.code}: ${error.message}`, ...lines],
    { ok: false, error, ...extra },
  );
}

export function clip(s: string, max = 2000): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}
