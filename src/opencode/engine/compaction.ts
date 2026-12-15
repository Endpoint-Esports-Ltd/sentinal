/**
 * Engine compaction context.
 *
 * Moved from the V1 plugin's `experimental.session.compacting`. Syncs the
 * active spec, restores memory, writes `.sentinal/compact-state.json` to the
 * WORKSPACE root (`roots.root`, never the identity), runs the PostCompact
 * parity hook, and returns the token-budgeted context strings for the
 * adapter to push (V1: `output.context`, V2: the `compaction` hook).
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { SidecarClient } from "../../sidecar/client.js";
import { findActivePlan, type ActivePlan } from "../../spec/detect.js";
import { processPostCompact } from "../../hooks/post-compact.js";
import { buildCompactionContext } from "../compaction-context.js";
import { buildSemanticQuery } from "../../memory/restore.js";
import type { PluginRoots } from "./helpers.js";
import { debugLog, errorMessage, type EngineHost } from "./host.js";
import type { CompactState, InstanceState, SessionRegistry } from "./state.js";

/** The sidecar calls `compactionContext` makes. */
export type CompactionSidecar = Pick<
  SidecarClient,
  "syncSpec" | "restoreContext" | "getCompactionConfig"
>;

/** A subset of the engine deps (`LifecycleDeps` is assignable). */
export interface CompactionDeps {
  sidecar: CompactionSidecar | null;
  host: EngineHost;
  roots: PluginRoots;
  registry: SessionRegistry;
  instance?: InstanceState;
}

/** Default `compaction.reserved` when the sidecar cannot read opencode.json. */
const DEFAULT_RESERVED_TOKENS = 10000;

/**
 * Build the enriched spec context with current task and progress.
 * NOTE: This formatting logic is duplicated from src/hooks/prompt-context.ts
 * (buildSpecContext). The OC plugin can't import from src/ since it's
 * deployed as a single bundled file. Keep both in sync when changing format.
 */
function formatSpecContext(activePlan: string, active: ActivePlan): string {
  const planStatus = active.spec.status ?? null;
  const tasks = active.spec.tasks ?? [];
  const total = tasks.length;
  const completed = tasks.filter(
    (t: { status: string }) => t.status === "complete",
  ).length;
  const remaining = total - completed;
  const percent = total > 0 ? Math.round((completed / total) * 100) : 0;
  const currentTask =
    tasks.find((t: { status: string }) => t.status === "in-progress") ??
    tasks.find((t: { status: string }) => t.status === "pending") ??
    null;

  const specLines = [
    "## Active Spec State",
    "",
    `**Active Plan:** ${activePlan}`,
    `**Status:** ${planStatus}`,
    `**Progress:** ${percent}% (${completed}/${total} tasks, ${remaining} remaining)`,
  ];
  if (currentTask) {
    specLines.push(
      `**Current Task:** Task ${(currentTask as { position: number; title: string }).position}: ${(currentTask as { position: number; title: string }).title}`,
    );
  }
  specLines.push(
    "",
    `Resume with \`/spec ${activePlan}\` to continue the workflow.`,
  );
  return specLines.join("\n");
}

/**
 * Context strings to inject when `sessionID` is compacted. Never throws for
 * sidecar failures (they only drop the memory part).
 */
export async function compactionContext(
  deps: CompactionDeps,
  sessionID: string,
): Promise<string[]> {
  const { sidecar, roots } = deps;
  // Plan discovery is worktree-local by design; the sidecar calls below
  // are keyed by the canonical identity.
  const active = findActivePlan(roots.workspace);
  const activePlan = active?.filePath ?? null;

  let memoryContext: string | null = null;
  try {
    if (sidecar) {
      const sq = buildSemanticQuery(roots.workspace);
      if (active)
        await sidecar.syncSpec(
          active.filePath,
          roots.identity,
          sessionID || undefined,
        );
      const restored = await sidecar.restoreContext(
        roots.identity,
        sq,
        roots.workspace,
      );
      if (restored.hasMemory) memoryContext = restored.markdown;
    }
  } catch (e) {
    debugLog(`compaction sidecar failed: ${errorMessage(e)}`);
  }

  if (roots.root) {
    try {
      const stateDir = join(roots.root, ".sentinal");
      mkdirSync(stateDir, { recursive: true });
      const state: CompactState = {
        activePlan,
        memoryContext,
        timestamp: new Date().toISOString(),
        cwd: roots.root,
      };
      writeFileSync(
        join(stateDir, "compact-state.json"),
        JSON.stringify(state, null, 2),
      );
    } catch (e) {
      debugLog(`compact-state write failed: ${errorMessage(e)}`);
    }

    // OC parity: PostCompact — verify compact state and inject context
    void processPostCompact({
      session_id: sessionID,
      transcript_path: "",
      cwd: roots.root,
      permission_mode: "default",
      hook_event_name: "PostCompact",
    }).catch(() => {
      /* non-fatal */
    });
  }

  const specContextStr =
    activePlan && active ? formatSpecContext(activePlan, active) : null;

  // Read compaction.reserved from user's opencode.json for token-budget sizing
  let reserved = DEFAULT_RESERVED_TOKENS;
  if (sidecar) {
    try {
      // Reads <root>/opencode.json off disk — local checkout, not identity.
      reserved = (await sidecar.getCompactionConfig(roots.workspace)).reserved;
    } catch {
      // Non-fatal — use default
    }
  }

  // Proportionally sized context (spec prioritized over memory)
  return buildCompactionContext({
    specContext: specContextStr,
    memoryContext,
    reservedTokens: reserved,
  });
}
