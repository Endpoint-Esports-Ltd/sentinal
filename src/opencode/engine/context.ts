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
 * System-prompt blocks for one turn of `sessionID`: the session's unread
 * notification digest, foreign projects' rules + queued hints, the active
 * plan line, and non-default model routing. Never throws.
 */
export async function systemBlocks(
  deps: ContextDeps,
  sessionID: string,
): Promise<string[]> {
  const { sidecar, roots } = deps;
  const blocks: string[] = [];
  try {
    const state = deps.registry.get(sessionID);

    // Session notifications. ⛔ NOT via the host's TUI log — that never
    // reaches the model. Claimed BEFORE the await so a concurrent turn cannot
    // read (and mark) twice; the shared helper only shows what it
    // successfully marked read, and never throws (an old sidecar without the
    // route simply yields nothing). Re-injected every turn: the system prompt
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
      blocks.push(state.notificationDigest.text);

    // Foreign projects' rules (every turn, under the total cap) and the
    // queued pre-edit memory hints (once).
    for (const block of state.foreignContext.systemBlocks()) blocks.push(block);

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
      blocks.push(
        `[Sentinal] Active plan: ${filePath} | Status: ${spec.status} | Task: ${current} | Progress: ${done}/${total}`,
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
          const parts = Object.entries(routing)
            .map(([k, v]) => `${k}=${v}`)
            .join(", ");
          blocks.push(
            `[Sentinal] Model routing: ${parts}. Use the specified model when invoking spec skills.`,
          );
        }
      } catch {
        // Sidecar unavailable for model routing — skip
      }
    }
  } catch (e) {
    debugLog(`system.transform failed: ${errorMessage(e)}`);
  }
  return blocks;
}
