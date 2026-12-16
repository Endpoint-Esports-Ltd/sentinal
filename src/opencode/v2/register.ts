/**
 * OpenCode 2 registration — Sentinal's behaviour on V2 hooks, transforms and
 * events, over the shared engine (`src/opencode/engine/`).
 *
 * Mapping (spike-corrected, docs/plans/2026-12-15-opencode-2-support-spike.md):
 *   • every tool event is normalized to the V1 vocabulary first (F5e);
 *   • `tool.hook("execute.before")` → `beforeTool`; a block is THROWN (F5a);
 *   • `tool.hook("execute.after")`  → `completed`: `afterTool` with the shell
 *     exit code (F5d), a block APPENDED to the result content — never thrown,
 *     a throw would discard the result of a call that already ran (F5b);
 *     `error`: `captureToolFailure`, keyed by the call id;
 *   • standing context → instruction entries (`context-sync.ts`): synced at
 *     `session.hook("prompt")` and `execute.after`; `session.hook("context")`
 *     pushes only the per-session fallback texts; `compaction` pushes
 *     `compactionContext` and puts the resume entry;
 *   • `session.hook("experimental.idle")` → the enforcing stop-guard;
 *   • `event.subscribe` → lifecycle for sessions of THIS location (F4);
 *   • `tool.transform` → `sentinal_tdd_status`; `mcp.transform` → Code Mode
 *     off for the `sentinal` MCP server (F12).
 *
 * Every registration is feature-checked and individually wrapped: a failure
 * is logged and the others continue — `setup` must never throw.
 * ⛔ No runtime `@opencode/*` import; nothing reaching the SQLite store.
 */

import type { SentinalEngine } from "../engine/engine.js";
import { debugLog, errorMessage } from "../engine/host.js";
import { createTddStatusTool } from "../native-tdd-status.js";
import {
  createContextSync,
  entrySyncCtx,
  type ContextSync,
} from "./context-sync.js";
import { createEntrySync } from "./entries.js";
import { startLifecycleLoop, type LifecycleLoop } from "./events.js";
import {
  normalizeInput,
  normalizeToolName,
  resultExitCode,
  resultText,
} from "./normalize.js";
import { createStopGuard } from "./stop-guard.js";
import type { ToolAfterEvent, V2Cleanup, V2Ctx } from "./types.js";

type TextPart = { type: "text"; text: string };
type Registration = { dispose?: () => Promise<void> | void };

const text = (t: string): TextPart => ({ type: "text", text: t });

/** Append a block to a completed result's content (string → array). */
function appendBlock(
  e: Extract<ToolAfterEvent, { status: "completed" }>,
  block: string,
): void {
  const result = e.result ?? {};
  const content = result.content;
  const parts =
    typeof content === "string"
      ? [text(content)]
      : Array.isArray(content)
        ? [...content]
        : [];
  e.result = { ...result, content: [...parts, text(block)] };
}

/** JSON Schema of `sentinal_tdd_status`, from the zod args' descriptions. */
function tddStatusSchema(): Record<string, unknown> {
  const { args } = createTddStatusTool(null);
  return {
    type: "object",
    properties: {
      file_path: { type: "string", description: args.file_path.description },
      spec_id: { type: "string", description: args.spec_id.description },
    },
    additionalProperties: false,
  };
}

export async function registerSentinal(
  ctx: V2Ctx,
  engine: SentinalEngine,
): Promise<V2Cleanup> {
  const registrations: Registration[] = [];
  const directory = ctx.location.directory;
  let loop: LifecycleLoop | null = null;

  async function register(
    name: string,
    fn: (() => Promise<Registration | void>) | undefined,
  ): Promise<void> {
    if (!fn) {
      debugLog(`v2: ${name} unavailable — skipped`);
      return;
    }
    try {
      const reg = await fn();
      if (reg) registrations.push(reg);
    } catch (e) {
      debugLog(`v2: registering ${name} failed: ${errorMessage(e)}`);
    }
  }

  const tool = ctx.tool;
  const session = ctx.session;
  const toolHook = tool?.hook;
  const sessionHook = session?.hook;

  // Entries need the prompt hook: a session's first sync (and the first
  // request's entries) must happen there (Spike Decision 1). Without it,
  // every session uses the context-hook fallback, as before.
  let promptHooked = false;
  let contextSync: ContextSync | null = null;
  await register(
    "session.hook(prompt)",
    sessionHook &&
      (async () => {
        const reg = await sessionHook("prompt", async (e) => {
          await contextSync?.sync(e.sessionID, "prompt");
        });
        promptHooked = true;
        return reg;
      }),
  );
  const cs = createContextSync({
    entries: createEntrySync(promptHooked ? entrySyncCtx(ctx) : {}),
    engine,
  });
  contextSync = cs;

  await register(
    "tool.hook(execute.before)",
    toolHook &&
      (() =>
        toolHook("execute.before", async (e) => {
          let block: string | undefined;
          try {
            const result = await engine.beforeTool({
              tool: normalizeToolName(e.tool),
              sessionID: e.sessionID,
              callID: e.id,
              args: normalizeInput(e.input),
            });
            block = result.block;
          } catch (err) {
            debugLog(`v2 execute.before failed: ${errorMessage(err)}`);
          }
          if (block) throw new Error(block); // F5a: the model sees it
        })),
  );

  await register(
    "tool.hook(execute.after)",
    toolHook &&
      (() =>
        toolHook("execute.after", async (e) => {
          try {
            await afterToolWork(e);
          } finally {
            await cs.sync(e.sessionID, "after"); // never rejects
          }
        })),
  );

  async function afterToolWork(e: ToolAfterEvent): Promise<void> {
    try {
      const toolName = normalizeToolName(e.tool);
      const args = normalizeInput(e.input);
      if (e.status === "error") {
        // V2 reports the user's permission decisions as tool errors
        // (spike F5c: "Permission denied: edit") — choices, not
        // failures; never remember them (V1 parity).
        const message = e.error?.message ?? String(e.error);
        if (/^\s*Permission denied:/.test(message)) return;
        await engine.captureToolFailure({
          tool: toolName,
          sessionID: e.sessionID,
          partID: e.id,
          error: e.error?.message ?? String(e.error),
          input: args,
          interrupted: false,
        });
        return;
      }
      const exitCode = resultExitCode(e.result);
      const metadata = (e.result?.metadata ?? {}) as Record<string, unknown>;
      const result = await engine.afterTool({
        tool: toolName,
        sessionID: e.sessionID,
        callID: e.id,
        args,
        output: resultText(e.result),
        metadata,
        ...(exitCode !== undefined ? { exitCode } : {}),
      });
      if (result.block) appendBlock(e, result.block); // F5b: never throw
    } catch (err) {
      debugLog(`v2 execute.after failed: ${errorMessage(err)}`);
    }
  }

  await register(
    "session.hook(context)",
    sessionHook &&
      (() =>
        sessionHook("context", async (e) => {
          try {
            const blocks = await cs.contextTexts(e.sessionID);
            const queued = loop?.takeContext(e.sessionID) ?? [];
            for (const b of [...blocks, ...queued]) e.system.push(text(b));
          } catch (err) {
            debugLog(`v2 context hook failed: ${errorMessage(err)}`);
          }
        })),
  );

  await register(
    "session.hook(compaction)",
    sessionHook &&
      (() =>
        sessionHook("compaction", async (e) => {
          try {
            for (const b of await engine.compactionContext(e.sessionID))
              e.system.push(text(b));
            await cs.compaction(e.sessionID); // puts sentinal-resume
          } catch (err) {
            debugLog(`v2 compaction hook failed: ${errorMessage(err)}`);
          }
        })),
  );

  const stopGuard = createStopGuard(ctx, engine);
  await register(
    "session.hook(experimental.idle)",
    sessionHook &&
      (() => sessionHook("experimental.idle", (e) => stopGuard.onIdle(e))),
  );

  const toolTransform = tool?.transform;
  await register(
    "tool.transform(sentinal_tdd_status)",
    toolTransform &&
      (() =>
        toolTransform((editor) => {
          const description = createTddStatusTool(null).description;
          editor.add({
            name: "sentinal_tdd_status",
            description,
            input: tddStatusSchema(),
            execute: async (input) => {
              // Resolved per call: the engine may (re)connect the sidecar.
              const r = (await createTddStatusTool(engine.deps.sidecar).execute(
                (input ?? {}) as Record<string, unknown>,
                {
                  directory,
                  worktree: directory,
                },
              )) as { content?: unknown };
              return {
                content:
                  typeof r?.content === "string"
                    ? r.content
                    : JSON.stringify(r ?? null),
              };
            },
          });
        })),
  );

  const mcpTransform = ctx.mcp?.transform;
  await register(
    "mcp.transform(codemode)",
    mcpTransform &&
      (() =>
        mcpTransform((editor) => {
          if (!editor.get("sentinal")) return;
          editor.update("sentinal", (c) => {
            c.codemode = false;
          });
        })),
  );

  try {
    loop = startLifecycleLoop(ctx, engine, {
      onStepStarted: (id) => cs.stepStarted(id),
      onCompactionEnded: (id) => cs.compactionEnded(id),
      onDeleted: (id) => cs.deleted(id),
    });
  } catch (e) {
    debugLog(`v2: event loop failed to start: ${errorMessage(e)}`);
  }

  /**
   * Unload: stop the event loop and end THIS instance's sessions. The shared
   * sidecar and dashboard are left running — other instances use them.
   */
  return async () => {
    const owned = [...(loop?.owned ?? [])];
    await loop?.stop().catch(() => {});
    await cs.unload(owned).catch(() => {}); // bounded
    for (const id of owned) {
      try {
        await engine.deps.sidecar?.endSession(id, { notification: false });
      } catch (e) {
        debugLog(`v2 unload endSession failed: ${errorMessage(e)}`);
      }
    }
    for (const reg of registrations) {
      try {
        await reg.dispose?.();
      } catch {
        /* the host disposes on unload anyway */
      }
    }
  };
}
