/**
 * Engine per-turn model context (system blocks).
 *
 * Moved from the V1 plugin's `experimental.chat.system.transform`. Returns the
 * blocks to append to the system prompt; the adapter pushes them (V1:
 * `output.system`, V2: `e.system.push({type:"text", text})`).
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import { createHash } from "node:crypto";
import type { SidecarClient } from "../../sidecar/client.js";
import { findActivePlan } from "../../spec/detect.js";
import { surfaceSessionNotifications } from "../../hooks/session-notifications.js";
import type { PluginRoots } from "./helpers.js";
import { debugLog, errorMessage, type EngineHost } from "./host.js";
import type { InstanceState, SessionRegistry } from "./state.js";

/** The sidecar calls `systemBlocks` makes. */
export type ContextSidecar = Pick<
  SidecarClient,
  "listSessionNotifications" | "markNotificationRead" | "getModelRouting"
>;

/** A subset of the engine deps (`LifecycleDeps` is assignable). */
export interface ContextDeps {
  sidecar: ContextSidecar | null;
  host: EngineHost;
  roots: PluginRoots;
  registry: SessionRegistry;
  instance?: InstanceState;
}

const DEFAULT_ROUTING = {
  planning: "opus",
  implementation: "sonnet",
  verification: "sonnet",
  plan_reviewer: "sonnet",
  spec_reviewer: "sonnet",
};

/**
 * Instruction-entry keys (OpenCode 2). All match `^[a-z0-9][a-z0-9._-]*$`
 * (spike Decision 6). `resume` is owned by the V2 adapter.
 */
export const ENTRY_KEYS = {
  plan: "sentinal-plan",
  routing: "sentinal-routing",
  notifications: "sentinal-notifications",
  hints: "sentinal-hints",
  resume: "sentinal-resume",
  /** `sentinal-rules-<first 12 hex of sha1(identity)>`. */
  rulesKey(identity: string): string {
    const hex = createHash("sha1").update(identity).digest("hex");
    return `sentinal-rules-${hex.slice(0, 12)}`;
  },
} as const;

/** One keyed piece of standing context. */
export interface ContextEntry {
  key: string;
  text: string;
}

/** An entry plus the V1 blocks it stands for (hints: one block per hint). */
interface ContextPart extends ContextEntry {
  blocks: string[];
}

const part = (key: string, text: string): ContextPart => ({
  key,
  text,
  blocks: [text],
});

/**
 * Keyed context entries for one turn of `sessionID`, in `systemBlocks`
 * order: notification digest (every call), one entry per foreign project's
 * rules, the drained hints (one joined entry, only on the draining call),
 * the active plan, non-default model routing. Never throws.
 */
export async function systemEntries(
  deps: ContextDeps,
  sessionID: string,
): Promise<ContextEntry[]> {
  return (await contextParts(deps, sessionID)).map(({ key, text }) => ({
    key,
    text,
  }));
}

/**
 * System-prompt blocks for one turn of `sessionID`: the session's unread
 * notification digest, foreign projects' rules + queued hints, the active
 * plan line, and non-default model routing. Never throws.
 */
export async function systemBlocks(
  deps: ContextDeps,
  sessionID: string,
): Promise<string[]> {
  return (await contextParts(deps, sessionID)).flatMap((p) => p.blocks);
}

async function contextParts(
  deps: ContextDeps,
  sessionID: string,
): Promise<ContextPart[]> {
  const { sidecar, roots } = deps;
  const parts: ContextPart[] = [];
  try {
    const state = deps.registry.get(sessionID);

    // Session notifications. ⛔ NOT via the host's TUI log — that never
    // reaches the model. Claimed BEFORE the await so a concurrent turn cannot
    // read (and mark) twice; the shared helper only shows what it
    // successfully marked read, and never throws (an old sidecar without the
    // route simply yields nothing). Re-emitted every turn: the system prompt
    // is rebuilt each turn.
    if (sidecar && !state.notificationDigest) {
      const sc = sidecar;
      const claim = { text: null as string | null };
      state.notificationDigest = claim;
      claim.text = await surfaceSessionNotifications(
        {
          listCandidates: (p, limit) => sc.listSessionNotifications(p, limit),
          markRead: (id) => sc.markNotificationRead(id),
        },
        roots.identity,
      );
    }
    if (state.notificationDigest?.text)
      parts.push(part(ENTRY_KEYS.notifications, state.notificationDigest.text));

    // Foreign projects' rules (every turn, under the total cap) and the
    // queued pre-edit memory hints (once).
    const fc = state.foreignContext;
    for (const r of fc.rulesBlocks())
      parts.push(part(ENTRY_KEYS.rulesKey(r.identity), r.text));
    const hints = fc.takeHints();
    if (hints.length > 0)
      parts.push({
        key: ENTRY_KEYS.hints,
        text: hints.join("\n\n"),
        blocks: hints,
      });

    // Inject active spec context (plan discovery — worktree-local)
    const active = findActivePlan(roots.workspace);
    if (active) {
      const { spec, filePath } = active;
      const total = spec.tasks.length;
      const done = spec.tasks.filter((t) => t.status === "complete").length;
      const current =
        spec.tasks.find((t) => t.status === "in-progress")?.title ??
        spec.tasks.find((t) => t.status === "pending")?.title ??
        "none";
      parts.push(
        part(
          ENTRY_KEYS.plan,
          `[Sentinal] Active plan: ${filePath} | Status: ${spec.status} | Task: ${current} | Progress: ${done}/${total}`,
        ),
      );
    }

    // Inject model routing hints if non-default
    if (sidecar) {
      try {
        const routing = await sidecar.getModelRouting();
        const isNonDefault = (
          Object.keys(DEFAULT_ROUTING) as Array<keyof typeof DEFAULT_ROUTING>
        ).some((k) => routing[k] !== DEFAULT_ROUTING[k]);
        if (isNonDefault) {
          const desc = Object.entries(routing)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ");
          parts.push(
            part(
              ENTRY_KEYS.routing,
              `[Sentinal] Model routing: ${desc}. Use the specified model when invoking spec skills.`,
            ),
          );
        }
      } catch {
        // Sidecar unavailable for model routing — skip
      }
    }
  } catch (e) {
    debugLog(`system.transform failed: ${errorMessage(e)}`);
  }
  return parts;
}
