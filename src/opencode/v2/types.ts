/**
 * OpenCode 2 plugin types — `import type` ONLY.
 *
 * Sourced from the exact-pinned devDependency `@opencode/plugin@2.5.1`
 * (`dist/promise/*.d.ts`). ⛔ Never import `@opencode/*` at runtime: the V2
 * bundle must not carry the package (Plugin.define is the identity function,
 * so a plain `{id, setup}` object is a valid plugin).
 *
 * `V2Ctx` is the structural subset of `Plugin.Context` the adapter uses,
 * with every domain optional: OpenCode 2.x minors rename domains (2.2 renamed
 * `ctx.catalog`), so each one is feature-checked before use. A real
 * `Plugin.Context` is assignable to it.
 */

import type { Plugin } from "@opencode/plugin";
import type { MCPEditor } from "@opencode/plugin/promise/mcp";
import type { SessionHooks } from "@opencode/plugin/promise/session";
import type { ToolEditor, ToolHooks } from "@opencode/plugin/promise/tool";

export type V2Context = Plugin.Context;
export type V2Plugin = Plugin.Plugin;
export type V2Cleanup = Plugin.Cleanup;
export type { MCPEditor, SessionHooks, ToolEditor, ToolHooks };

export type ToolBeforeEvent = ToolHooks["execute.before"];
export type ToolAfterEvent = ToolHooks["execute.after"];
export type SessionContextEvent = SessionHooks["context"];
export type SessionCompactionEvent = SessionHooks["compaction"];
export type SessionIdleEvent = SessionHooks["experimental.idle"];
export type SessionPromptEvent = SessionHooks["prompt"];

type Ctx = Plugin.Context;

/** The part of the plugin context Sentinal uses; every domain optional. */
export interface V2Ctx {
  readonly location: { readonly directory: string };
  readonly session?: Partial<
    Pick<
      Ctx["session"],
      "hook" | "context" | "list" | "get" | "synthetic" | "instructions"
    >
  >;
  readonly tool?: Partial<Pick<Ctx["tool"], "hook" | "transform">>;
  readonly event?: Partial<Pick<Ctx["event"], "subscribe">>;
  readonly mcp?: Partial<Pick<Ctx["mcp"], "transform">>;
}

/**
 * The fields of a lifecycle event Sentinal reads (`session.created`,
 * `session.deleted`, `session.compaction.ended` — fixtures/v2/events.json).
 * Typed loosely on purpose: the stream is server-wide and versioned.
 */
export interface V2LifecycleEvent {
  readonly type: string;
  readonly location?: { readonly directory?: string };
  readonly data?: {
    readonly sessionID?: string;
    readonly parentID?: string;
    readonly title?: string;
    readonly location?: { readonly directory?: string };
  };
}
