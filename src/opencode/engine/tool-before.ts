/**
 * Engine — before a tool runs: TDD guard, foreign-rules noting, redirect
 * hints and pre-edit guidance.
 *
 * Moved from the V1 plugin (`sidecarTddGuard`, `tool.execute.before`). The
 * engine never throws: a guard verdict comes back as `block`, and each
 * adapter decides how to block (V1 and V2 both throw from their before hook).
 * Works in V1 vocabulary (`edit`, `filePath`); the V2 adapter normalizes.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import { resolve } from "node:path";
import type { SidecarClient } from "../../sidecar/client.js";
import { isGuardedFile } from "../../utils/tdd.js";
import { resolveFileProject } from "../../project/file-project.js";
import { toolFilePaths } from "../patch-paths.js";
import {
  getFetchHint,
  getGrepHint,
  getPreEditGuide,
  tddGuardLookup,
} from "./helpers.js";
import { debugLog, errorMessage, type ToolCall } from "./host.js";
import type { SessionState } from "./state.js";
import {
  fileProjectFor,
  hostLog,
  sessionRootsOf,
  type ToolDeps,
} from "./tool-failure.js";

/** Edit tools the TDD guard and tracker watch (`apply_patch`: its patch's targets). */
export const TDD_EDIT_TOOLS = [
  "write",
  "edit",
  "multiedit",
  "patch",
  "apply_patch",
];

/** Tools whose file targets count as an EDIT (foreign rules injection). */
export const EDIT_TOOLS = [
  "write",
  "edit",
  "multiedit",
  "patch",
  "apply_patch",
];

/** The sidecar calls the before phase makes. */
export type ToolBeforeSidecar = Pick<
  SidecarClient,
  "getTddState" | "memorySearch"
>;

export type ToolBeforeDeps = ToolDeps<ToolBeforeSidecar>;

export interface BeforeToolResult {
  /** Present when the call must be blocked (the model sees this text). */
  block?: string;
  /** Hints logged for this call (pre-edit guides are also queued for the model). */
  hints: string[];
}

const STATE_DESCRIPTIONS: Record<string, string> = {
  IDLE: "no test has been written yet for this file",
  TEST_WRITTEN: "a test has been written but not confirmed to fail yet",
  GREEN_CONFIRMED: "the previous TDD cycle is complete",
};

/** The TDD guard's block message for a file in `state`. */
export function tddGuardMessage(state: string): string {
  const desc = STATE_DESCRIPTIONS[state] ?? "TDD state is unknown";
  return `[Sentinal TDD Guard] Cannot edit implementation file: ${desc}.\nFollow RED-GREEN-REFACTOR:\n  1. Write a failing test\n  2. Run tests and confirm failure\n  3. Only then edit implementation`;
}

/**
 * TDD guard for one file: the block message, or null when allowed. Enforced
 * when the FILE's project or the SESSION's project has an active spec
 * (cross-project scope); the file's project is resolved only past the cheap
 * checks. Fails open when the sidecar is unavailable.
 */
export async function tddGuard(
  deps: ToolBeforeDeps,
  state: SessionState,
  tool: string,
  filePath: string,
): Promise<string | null> {
  const sidecar = deps.sidecar;
  if (!sidecar) return null;
  if (!TDD_EDIT_TOOLS.includes(tool.toLowerCase())) return null;
  if (!isGuardedFile(filePath)) return null;
  try {
    const { state: tdd, hasActiveSpec } = await tddGuardLookup(
      sidecar,
      filePath,
      fileProjectFor(deps, state, filePath),
      sessionRootsOf(deps),
    );
    if (!hasActiveSpec) return null;
    if (tdd === "RED_CONFIRMED") return null;
    return tddGuardMessage(tdd);
  } catch {
    return null; // sidecar unavailable, don't block
  }
}

/**
 * Run the before-tool phase. Resolves `{block}` when any named file is
 * guarded (an `apply_patch` is blocked if any one target is). Never throws.
 */
export async function beforeTool(
  deps: ToolBeforeDeps,
  call: ToolCall,
): Promise<BeforeToolResult> {
  const hints: string[] = [];
  try {
    const { tool } = call;
    const args = call.args ?? {};
    const state = deps.registry.get(call.sessionID);
    const workspace = deps.roots.workspace;

    // TDD guard — every file the call names.
    const filePaths = toolFilePaths(tool, args, workspace);
    for (const filePath of filePaths) {
      const block = await tddGuard(deps, state, tool, filePath);
      if (block) return { block, hints };
    }

    // First edit in a foreign project: its .sentinal/rules join the system
    // prompt (every later turn; see src/opencode/foreign-context.ts).
    if (EDIT_TOOLS.includes(tool.toLowerCase())) {
      for (const filePath of filePaths)
        state.foreignContext.noteEdit(
          fileProjectFor(deps, state, filePath),
          resolve(workspace, filePath),
        );
    }

    // Tool redirect hints (host log only, as before).
    if (tool === "grep" && typeof args.pattern === "string") {
      const grepHint = getGrepHint(args.pattern);
      if (grepHint) {
        hints.push(grepHint);
        await hostLog(deps, "info", grepHint);
      }
    }
    if (tool === "webfetch") {
      const fetchHint = getFetchHint();
      hints.push(fetchHint);
      await hostLog(deps, "info", fetchHint);
    }

    // Pre-edit guidance: file-specific observations of the FILE's project.
    const sidecar = deps.sidecar;
    if (sidecar) {
      for (const filePath of filePaths) {
        // Not `fileProjectFor`: a read of another repo does not "touch" it.
        const guide = await getPreEditGuide(
          sidecar,
          filePath,
          resolveFileProject(filePath, sessionRootsOf(deps)).identity,
        );
        if (guide) {
          // The host log never reaches the model — queue it for the next
          // system prompt too (pushed once, then dropped).
          state.foreignContext.queueHint(guide);
          hints.push(guide);
          await hostLog(deps, "info", guide);
        }
      }
    }
  } catch (e) {
    debugLog(`beforeTool failed: ${errorMessage(e)}`);
  }
  return { hints };
}
