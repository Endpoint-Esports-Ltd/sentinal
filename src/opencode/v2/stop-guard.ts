/**
 * Enforcing stop-guard for OpenCode 2 (`session.hook("experimental.idle")`).
 *
 * The engine's `idleDecision` is pure; this module ENFORCES it: when the
 * session would idle on an unfinished plan it owns, a synthetic message is
 * admitted (`host.notifyModel` → `ctx.session.synthetic`), which continues
 * the same execution instead of idling (F7). Bounded so an unresponsive model
 * cannot loop forever:
 *
 *   • at most `NUDGE_BUDGET` nudges per fingerprint (`plan | status |
 *     completed/total` — any progress resets the budget), with escalating
 *     wording; after the last one a single `warning` notification is raised
 *     (`source: "stop-guard"`) and the session is allowed to idle;
 *   • never for a subagent session (F7: the hook fires for them too) and
 *     never while background work is listed.
 *
 * ⛔ No runtime `@opencode/*` import; nothing reaching the SQLite store.
 */

import type { SentinalEngine } from "../engine/engine.js";
import { debugLog, errorMessage } from "../engine/host.js";
import type { SessionState } from "../engine/state.js";
import type { V2Ctx } from "./types.js";

/** Nudges sent per fingerprint before Sentinal lets the session idle. */
export const NUDGE_BUDGET = 3;

/** The model-visible text of nudge `n` (1-based). */
export function nudgeText(n: number, reason: string): string {
  if (n <= 1) return `[Sentinal] ${reason} — resume the plan.`;
  if (n === 2)
    return `[Sentinal] Still unresolved: ${reason} — continue the plan, or run /pause to stop deliberately.`;
  return `[Sentinal] Final reminder: ${reason}. Sentinal will stop nudging for this plan state.`;
}

export interface IdleEvent {
  readonly sessionID: string;
  readonly background?: ReadonlyArray<unknown>;
}

export interface StopGuard {
  onIdle(e: IdleEvent): Promise<void>;
}

/**
 * The session's state, learning `isSubagent` from `ctx.session.get` (once)
 * when the session was never seen (no `session.created` for it).
 */
async function stateFor(
  ctx: V2Ctx,
  engine: SentinalEngine,
  asked: Set<string>,
  sessionID: string,
): Promise<SessionState> {
  const known = engine.deps.registry.peek(sessionID);
  if (known || asked.has(sessionID) || !ctx.session?.get)
    return known ?? engine.session(sessionID);
  asked.add(sessionID);
  let parentID: unknown = null;
  try {
    const info: unknown = await ctx.session.get({ sessionID });
    if (typeof info === "object" && info !== null)
      parentID = (info as { parentID?: unknown }).parentID ?? null;
  } catch (e) {
    debugLog(`v2 session.get failed: ${errorMessage(e)}`);
  }
  const state = engine.session(sessionID);
  state.isSubagent = typeof parentID === "string" && parentID !== "";
  return state;
}

async function notifyBudgetSpent(
  engine: SentinalEngine,
  sessionID: string,
  reason: string,
): Promise<void> {
  try {
    await engine.deps.sidecar?.insertNotification({
      type: "warning",
      title: "Sentinal stop-guard gave up nudging",
      message: `Session ${sessionID} kept stopping with an unfinished plan after ${NUDGE_BUDGET} reminders: ${reason}`,
      source: "stop-guard",
      sessionId: sessionID,
      projectPath: engine.roots.identity,
    });
  } catch (e) {
    debugLog(`stop-guard notification failed: ${errorMessage(e)}`);
  }
}

export function createStopGuard(ctx: V2Ctx, engine: SentinalEngine): StopGuard {
  const asked = new Set<string>();
  return {
    async onIdle(e) {
      try {
        const id = e.sessionID;
        if (!id) return;
        const state = await stateFor(ctx, engine, asked, id);
        if (state.isSubagent) return;
        const background = e.background ?? [];
        if (background.length > 0) return;

        const decision = await engine.idleDecision(id, { background });
        if (!decision.block) {
          state.nudge = { fingerprint: null, count: 0 };
          return;
        }
        const fingerprint = decision.fingerprint ?? "unknown";
        if (state.nudge.fingerprint !== fingerprint)
          state.nudge = { fingerprint, count: 0 };
        if (state.nudge.count >= NUDGE_BUDGET) return;

        state.nudge.count++;
        const reason = decision.reason ?? "the active plan is unfinished";
        const text = nudgeText(state.nudge.count, reason);
        const delivered =
          (await engine.deps.host.notifyModel?.(id, text)) ?? false;
        debugLog(
          `stop-guard nudge ${state.nudge.count}/${NUDGE_BUDGET} (${delivered ? "delivered" : "not delivered"}) for ${id}`,
        );
        if (state.nudge.count === NUDGE_BUDGET)
          await notifyBudgetSpent(engine, id, reason);
      } catch (err) {
        debugLog(`stop-guard failed: ${errorMessage(err)}`);
      }
    },
  };
}
