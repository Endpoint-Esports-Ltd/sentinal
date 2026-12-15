/**
 * Sentinal Plugin for OpenCode 1.x (V1 hook API) — thin adapter.
 *
 * Quality enforcement plugin for TypeScript, Angular, and NestJS projects:
 * edit-time guards (file length, framework patterns, TDD), tool redirection
 * hints, context monitoring, session state across compaction, and persistent
 * memory (auto-capture + restore).
 *
 * All behaviour lives in the host-neutral engine (`src/opencode/engine/`),
 * shared with the native OpenCode 2 plugin (`sentinal-v2.ts`). This file only
 * maps V1 hook payloads onto the engine's normalized types and back:
 *   • a `block` from the engine is THROWN (V1's tool-blocking API);
 *   • host log lines go to `client.app.log` (the TUI log panel);
 *   • V1 serves one session per plugin instance, so the engine runs in
 *     `v1-eager` mode (an `opencode-<ts>` placeholder until the real id).
 *
 * NOTE: This plugin runs inside OpenCode's embedded runtime. All DB
 * operations go through the sidecar HTTP API — no bun:sqlite dependency.
 * Imports are from specific source files (not the barrel export) to avoid
 * pulling in bun:sqlite transitively during bundling.
 */

import { createSentinalEngine } from "../../../src/opencode/engine/engine.js";
import type {
  EngineHost,
  LogLevel,
} from "../../../src/opencode/engine/host.js";
import { debugLog, errorMessage } from "../../../src/opencode/engine/host.js";
import { buildLivenessProbe } from "../../../src/opencode/session-liveness.js";
import { createTddStatusTool } from "../../../src/opencode/native-tdd-status.js";
import {
  createSpecWorktreeAdaptor,
  type WorkspaceAdaptor,
} from "../../../src/opencode/workspace-adaptor.js";
import type { SessionMessage } from "../../../src/sessions/token-usage.js";

// Type definitions for OpenCode plugin system
interface PluginContext {
  project: { name: string; path: string };
  directory: string;
  worktree: string;
  client: {
    app: {
      log(options: {
        body: { service: string; level: string; message: string };
      }): Promise<void>;
    };
    session: {
      messages(options: { path: { id: string } }): Promise<unknown>;
    };
  };
  $: (strings: TemplateStringsArray, ...values: unknown[]) => unknown;
  experimental_workspace?: {
    register(type: string, adaptor: WorkspaceAdaptor): void;
  };
}

type Plugin = (context: PluginContext) => Promise<PluginHooks>;

interface ToolDefinition {
  description: string;
  args: Record<string, unknown>;
  execute(
    args: Record<string, unknown>,
    context: { directory: string; worktree: string },
  ): Promise<unknown>;
}

interface PluginHooks {
  // Shapes mirror the installed @opencode-ai/plugin types (dist/index.d.ts):
  // before: args are WRITABLE on `output` (that is the args-rewriting API);
  // after:  args arrive on `input`, and `output` is {title, output, metadata}.
  "tool.execute.before"?: (
    input: { tool: string; sessionID?: string; callID?: string },
    output: { args: Record<string, unknown> },
  ) => Promise<void>;
  "tool.execute.after"?: (
    input: {
      tool: string;
      sessionID?: string;
      callID?: string;
      args: Record<string, unknown>;
    },
    output: {
      title: string;
      output: string;
      metadata: Record<string, unknown>;
    },
  ) => Promise<void>;
  "experimental.session.compacting"?: (
    input: { sessionID: string },
    output: { context: string[]; prompt?: string },
  ) => Promise<void>;
  "experimental.chat.system.transform"?: (
    input: Record<string, unknown>,
    output: Record<string, unknown>,
  ) => Promise<void>;
  "compaction.autocontinue"?: (
    input: { sessionID: string },
    output: { continue: boolean; context: string[] },
  ) => Promise<void>;
  event?: (input: {
    event: {
      type: string;
      properties?: {
        info?: {
          id?: string;
          parentSessionId?: string;
          title?: string;
        };
        // `message.part.updated` — the REAL payload observed on OpenCode
        // 1.18.32 is `{sessionID, part, time}` (Task 8 spike). Typed locally
        // and loosely on purpose: do not trust the SDK 1.4.7 union.
        sessionID?: string;
        part?: EventToolPart;
        time?: unknown;
      };
      sessionID?: string;
    };
  }) => Promise<void>;
  tool?: Record<string, ToolDefinition>;
}

/** A message part as delivered on `message.part.updated` (tool parts only read). */
interface EventToolPart {
  id?: string;
  sessionID?: string;
  messageID?: string;
  type?: string;
  callID?: string;
  tool?: string;
  state?: {
    status?: string;
    input?: Record<string, unknown>;
    error?: unknown;
    metadata?: Record<string, unknown>;
  };
}

// ⛔ This module must export ONLY the plugin function: OpenCode V1 invokes
// EVERY function export of a plugin module as a plugin factory (upstream
// getLegacyPlugins) — exporting helpers from here caused the 2026-06-10
// plugin-load failures (src/opencode/plugin-exports.test.ts).

/** V1 shell tools put the exit code at `metadata.exit` (older: exitCode). */
function exitCodeOf(metadata: Record<string, unknown>): number | undefined {
  const exitCode = metadata.exit ?? metadata.exitCode ?? metadata.exit_code;
  return typeof exitCode === "number" ? exitCode : undefined;
}

// ─── Plugin ──────────────────────────────────────────────────────────────────

export const SentinalPlugin: Plugin = async ({
  client,
  directory,
  worktree,
  experimental_workspace,
}) => {
  const host: EngineHost = {
    log: (level: LogLevel, message: string) =>
      client.app.log({ body: { service: "sentinal", level, message } }),
    sessionMessages: async (sessionID) => {
      // Our eager "opencode-<ts>" ids cause Hono validator errors in the TUI.
      if (sessionID.startsWith("opencode-")) return null;
      const response = await client.session.messages({
        path: { id: sessionID },
      });
      const messages = ((response as { data?: unknown } | null)?.data ??
        response ??
        []) as SessionMessage[];
      return Array.isArray(messages) ? messages : null;
    },
  };

  const engine = createSentinalEngine({
    directory,
    worktree,
    host,
    sessionMode: "v1-eager",
  });
  await engine.init();
  const sidecar = engine.deps.sidecar;
  /** V1 keys every per-session row on the instance's current session. */
  const current = (fallback?: string): string =>
    engine.currentSessionID() ?? fallback ?? "";

  // Register workspace adaptor if the API is available (OC 1.4.4+)
  if (experimental_workspace) {
    experimental_workspace.register(
      "sentinal-spec-worktree",
      // Wire `log` so the adaptor's loud "worktree unresolved" warning surfaces
      // in plugin.debug.log instead of being silently swallowed (2026-07-24).
      createSpecWorktreeAdaptor(sidecar, undefined, { logger: debugLog }),
    );
    debugLog("workspace adaptor registered: sentinal-spec-worktree");
  }

  return {
    "tool.execute.before": async (input, output) => {
      const result = await engine.beforeTool({
        tool: input.tool,
        sessionID: current(input.sessionID),
        callID: input.callID,
        args: output.args || {},
      });
      if (result.block) throw new Error(result.block);
    },

    "tool.execute.after": async (input, output) => {
      // ⛔ In the AFTER hook, args live on `input` (output is {title, output,
      // metadata}). Reading `output.args` here was the C1 bug that left the
      // whole quality gate dead on OpenCode.
      const metadata = (output.metadata ?? {}) as Record<string, unknown>;
      const exitCode = exitCodeOf(metadata);
      const result = await engine.afterTool({
        tool: input.tool,
        sessionID: current(input.sessionID),
        callID: input.callID,
        args: (input.args ?? {}) as Record<string, unknown>,
        output: typeof output.output === "string" ? output.output : "",
        metadata,
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      if (result.block) throw new Error(result.block);
    },

    "experimental.session.compacting": async (input, output) => {
      const blocks = await engine.compactionContext(current(input.sessionID));
      blocks.forEach((c) => output.context.push(c));
    },

    "experimental.chat.system.transform": async (_input, output) => {
      try {
        // Discover output shape — log keys for debugging
        const keys = Object.keys(output);
        debugLog(`system.transform output keys: [${keys.join(", ")}]`);
        const systemArr = (output.system ?? output.context) as
          string[] | undefined;
        if (!Array.isArray(systemArr)) {
          debugLog(
            `system.transform: no usable array in output — skipping injection`,
          );
          return;
        }
        for (const block of await engine.systemBlocks(current()))
          systemArr.push(block);
      } catch (e) {
        debugLog(`system.transform failed: ${errorMessage(e)}`);
      }
    },

    event: async ({ event }) => {
      // Thrown tool failures (edit/read/schema errors…) never reach
      // tool.execute.after on V1 — this event is their only signal. Bash
      // failures always finish `completed`, so they cannot be double-captured.
      if (event.type === "message.part.updated") {
        const part = event.properties?.part;
        if (part?.type === "tool" && part.state?.status === "error") {
          await engine.captureToolFailure({
            tool: typeof part.tool === "string" ? part.tool : "",
            sessionID: current(part.sessionID),
            partID: typeof part.id === "string" ? part.id : "",
            error: typeof part.state.error === "string" ? part.state.error : "",
            input: part.state.input ?? {},
            interrupted: part.state.metadata?.interrupted === true,
          });
        }
        return;
      }

      if (event.type === "session.created") {
        // Real session ID lives at event.properties.info.id (OpenCode SDK structure)
        const info = event.properties?.info;
        await engine.sessionCreated({
          sessionID: info?.id ?? event.sessionID ?? `opencode-${Date.now()}`,
          parentID: info?.parentSessionId ?? null,
          ...(info?.title ? { title: info.title } : {}),
        });
      }

      // session.updated fires on resume and metadata changes — use it to
      // capture the real session ID when session.created didn't fire (e.g.
      // `opencode -s <id>`).
      if (event.type === "session.updated") {
        const realId = event.properties?.info?.id;
        if (realId) await engine.sessionAdopted(realId);
      }

      if (event.type === "session.deleted") {
        const id = engine.currentSessionID();
        if (id) await engine.sessionDeleted(id);
      }

      if (event.type === "session.idle") {
        // Session-aware stop decision — ADVISORY on V1 (warn log only; V1 has
        // no hard-deny equivalent). Liveness prefers the OpenCode SDK
        // active-sessions API; the engine falls back to the sidecar.
        let livenessProbe: ((id: string) => boolean) | undefined;
        try {
          const probe = await buildLivenessProbe({ client });
          if (probe) livenessProbe = probe;
        } catch {
          /* engine falls back to sidecar-backed liveness */
        }
        const decision = await engine.idleDecision(current(), {
          ...(livenessProbe ? { livenessProbe } : {}),
        });
        if (decision.block && decision.reason) {
          await client.app.log({
            body: {
              service: "sentinal",
              level: "warn",
              message: `[Sentinal] ${decision.reason}`,
            },
          });
        }
      }
    },

    // ─── compaction.autocontinue ───────────────────────────────────────────
    // Fires after compaction completes. Pause if TDD is RED; inject spec
    // resume directive if a spec is active. Experimental — wrap in try/catch.
    "compaction.autocontinue": async (_input, output) => {
      try {
        const result = await engine.autocontinue(current());
        if (!result.shouldContinue) output.continue = false;
        result.context.forEach((c) => output.context.push(c));
      } catch (e) {
        debugLog(`compaction.autocontinue error: ${errorMessage(e)}`);
      }
    },

    // ─── Native tools ──────────────────────────────────────────────────────
    tool: {
      sentinal_tdd_status: createTddStatusTool(sidecar),
    },
  };
};

export default SentinalPlugin;
