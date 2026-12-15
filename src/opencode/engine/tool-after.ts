/**
 * Engine — after a tool completed: quality checks (sync, may block), then a
 * fire-and-forget phase for context monitoring, the TDD tracker and memory
 * capture (including non-zero shell exits as `auto-capture-failure`).
 *
 * Moved from the V1 plugin (`sidecarTddTrack`, `tool.execute.after`). The
 * engine never throws: a quality verdict comes back as `block` (V1 throws it;
 * V2 appends it to the result — a throw there would discard the result).
 * The async phase is returned as `pending` so callers/tests may await it;
 * adapters normally ignore it. The exit code comes from `ToolResult.exitCode`
 * (filled by the adapter) — never probed from metadata here.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { SidecarClient } from "../../sidecar/client.js";
import {
  getExpectedTestPaths,
  getImplPathForTest,
  isTestFile,
} from "../../utils/tdd.js";
import { checkNestPatterns } from "../../checkers/nestjs.js";
import { isAngularFile } from "../../checkers/angular.js";
import { detectFramework } from "../../checkers/detect.js";
import { checkFileLength } from "../../utils/file-length.js";
import {
  analyzeEvent,
  MIN_CAPTURE_CONFIDENCE,
  TEST_FAIL_INDICATORS,
  TEST_PASS_INDICATORS,
  type ToolEvent,
} from "../../memory/capture.js";
import {
  aggregateTokenUsage,
  CONTEXT_CHECK_INTERVAL,
} from "../../sessions/token-usage.js";
import { getContextWarning } from "../../sessions/context-display.js";
import { testRunScope } from "../../utils/test-run-scope.js";
import { resolveFileProject } from "../../project/file-project.js";
import { toolFilePaths } from "../patch-paths.js";
import { transitionTddStateByProject } from "./helpers.js";
import { debugLog, errorMessage, type ToolResult } from "./host.js";
import type { SessionState } from "./state.js";
import { TDD_EDIT_TOOLS } from "./tool-before.js";
import {
  BASH_TOOLS,
  captureKeyFor,
  fileProjectFor,
  hostLog,
  noteProject,
  sendObservation,
  sessionRootsOf,
  shellFailureObservation,
  type FailurePayload,
  type ToolDeps,
} from "./tool-failure.js";

const TS_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".mts"];

const QUALITY_TOOLS = ["write", "edit", "multiedit", "patch", "apply_patch"];

const MEMORY_TOOLS = [...QUALITY_TOOLS, ...BASH_TOOLS];

/** The sidecar calls the after phase makes. */
export type ToolAfterSidecar = Pick<
  SidecarClient,
  "getTddState" | "setTddState" | "tddTransition" | "addObservation"
>;

export type ToolAfterDeps = ToolDeps<ToolAfterSidecar>;

export interface AfterToolResult {
  /** Present when the edit must be blocked (critical quality issues). */
  block?: string;
  /** The fire-and-forget phase; never rejects. */
  pending: Promise<void>;
}

// ─── Sync phase: quality checks ──────────────────────────────────────────────

/** Issues for one TS-like file, and whether any is critical. */
function fileIssues(
  deps: ToolAfterDeps,
  state: SessionState,
  filePath: string,
  issues: string[],
): boolean {
  let block = false;
  try {
    const content = readFileSync(filePath, "utf-8");
    const lengthResult = checkFileLength(
      filePath,
      content.split("\n").length,
      content,
    );
    if (lengthResult) {
      issues.push(lengthResult.message);
      if (lengthResult.severity === "block") block = true;
    }
    for (const r of checkNestPatterns(filePath, content)) {
      issues.push(`[NestJS] ${r.message}`);
      if (r.severity === "error") block = true;
    }
    // Filesystem probe — must read the FILE's own local checkout
    // (resolved only for Angular files; nothing else needs it).
    if (
      isAngularFile(filePath) &&
      detectFramework(fileProjectFor(deps, state, filePath).workspace).includes(
        "angular",
      )
    ) {
      if (
        content.includes("@Component") &&
        !content.includes("standalone: true")
      )
        issues.push(
          `[Angular] Standalone components are required in Angular 17+. Add 'standalone: true' to @Component decorator.`,
        );
      if (content.includes("*ngIf") || content.includes("*ngFor"))
        issues.push(
          `[Angular] Use Angular 17+ control flow (@if, @for) instead of *ngIf/*ngFor.`,
        );
    }
  } catch {
    /* file might not exist yet */
  }
  if (!isTestFile(filePath)) {
    const testPaths = getExpectedTestPaths(filePath);
    if (testPaths.length > 0 && !testPaths.some((tp) => existsSync(tp)))
      issues.push(`No companion test file found. Expected: ${testPaths[0]}`);
  }
  return block;
}

// ─── Async phase: TDD tracker ────────────────────────────────────────────────

/**
 * TDD tracker: TEST_WRITTEN on a test edit (keyed by the FILE's project,
 * never downgrading RED_CONFIRMED), bulk confirm_red / confirm_green on a
 * test run, scoped to the tests the command named (a `-t` run never confirms
 * GREEN). Never throws.
 */
export async function trackTdd(
  deps: ToolAfterDeps,
  state: SessionState,
  tool: string,
  filePath: string | undefined,
  bashOutput: string | undefined,
  command: string | undefined,
  cwd: string,
): Promise<void> {
  const sidecar = deps.sidecar;
  if (!sidecar) return;
  const session = sessionRootsOf(deps);
  const note = (p: { identity: string; foreign: boolean }) =>
    noteProject(state, p);
  try {
    const name = tool.toLowerCase();
    const runScope = () => testRunScope({ command, cwd });

    if (TDD_EDIT_TOOLS.includes(name) && filePath && isTestFile(filePath)) {
      const implPath = getImplPathForTest(filePath) ?? filePath;
      const file = resolveFileProject(filePath, session);
      note(file);
      const projectPath = file.identity;
      const current = await sidecar
        .getTddState(implPath, projectPath)
        .catch(() => null);
      if (current?.state === "RED_CONFIRMED") return;
      await sidecar.setTddState({
        filePath: implPath,
        state: "TEST_WRITTEN",
        testFilePath: filePath,
        projectPath,
      });
      return;
    }
    if (name !== "bash" || !bashOutput) return;
    if (TEST_FAIL_INDICATORS.some((r) => r.test(bashOutput))) {
      const groups = await transitionTddStateByProject(
        sidecar,
        "confirm_red",
        runScope(),
        session,
      );
      groups.forEach(note);
      return;
    }
    if (TEST_PASS_INDICATORS.some((r) => r.test(bashOutput))) {
      const scope = runScope();
      if (scope.nameFiltered) return;
      const groups = await transitionTddStateByProject(
        sidecar,
        "confirm_green",
        scope,
        session,
      );
      groups.forEach(note);
    }
  } catch (e) {
    debugLog(
      `tdd-track failed (tool=${tool}, session=${session.identity}): ${errorMessage(e)}`,
    );
  }
}

// ─── Async phase: context monitoring ─────────────────────────────────────────

async function monitorContext(
  deps: ToolAfterDeps,
  state: SessionState,
  sessionID: string,
): Promise<void> {
  state.toolCallCount++;
  // Eager "opencode-<ts>" placeholder ids are unknown to the host.
  if (!sessionID || sessionID.startsWith("opencode-")) return;
  if (state.toolCallCount % CONTEXT_CHECK_INTERVAL !== 0) return;
  try {
    const messages = await deps.host.sessionMessages(sessionID);
    if (!Array.isArray(messages)) return;
    const usage = aggregateTokenUsage(messages);
    const warning = getContextWarning(usage);
    if (warning)
      await hostLog(
        deps,
        usage.percent >= 95 ? "error" : "warn",
        `[Sentinal] ${warning}`,
      );
  } catch {
    /* non-fatal */
  }
}

// ─── Async phase: memory capture ─────────────────────────────────────────────

async function captureMemory(
  deps: ToolAfterDeps,
  state: SessionState,
  result: ToolResult,
  filePaths: string[],
  issues: string[],
  shouldBlock: boolean,
  command: string | undefined,
  workdir: string,
): Promise<void> {
  const sessionID = result.sessionID;
  const tool = result.tool;
  const filePath = filePaths[0];
  // A patch may span repos: every target's project counts as touched.
  for (const p of filePaths.slice(1)) fileProjectFor(deps, state, p);
  if (!sessionID) return;
  const key = captureKeyFor(deps, state, { filePath, command, cwd: workdir });
  const isBash = BASH_TOOLS.includes(tool);
  const raw = typeof result.output === "string" ? result.output : "";

  let eventOutput: string | undefined =
    isBash && raw.length > 0 ? raw.slice(0, 2000) : undefined;
  if (!eventOutput && issues.length > 0)
    eventOutput = issues.join("\n").slice(0, 500);

  // A KNOWN exit code overrides the text heuristics (D9).
  let eventSuccess = !shouldBlock;
  let eventExitCode: number | undefined;
  let failurePayload: FailurePayload | null = null;
  const exitCode = result.exitCode;
  if (isBash && typeof exitCode === "number") {
    eventSuccess = exitCode === 0;
    eventExitCode = exitCode;
    // Built here, SENT after the heuristic path: awaiting before
    // eventBuffer.push would let a later call's event overtake this one and
    // break error→fix sequencing.
    failurePayload = shellFailureObservation(sessionID, key, {
      tool,
      command,
      output: raw,
      exitCode,
    });
  }

  const event: ToolEvent = {
    toolName: tool,
    filePath,
    success: eventSuccess,
    output: eventOutput,
    timestamp: Date.now(),
    ...(eventExitCode !== undefined && { exitCode: eventExitCode }),
  };
  state.eventBuffer.push(event);
  const decision = analyzeEvent(event, state.eventBuffer);
  if (decision.shouldCapture && decision.confidence >= MIN_CAPTURE_CONFIDENCE) {
    await sendObservation(deps.sidecar, {
      sessionId: sessionID,
      projectPath: key.projectPath,
      type: decision.type,
      title: decision.title,
      content: decision.content,
      filePaths: decision.filePaths,
      tags: decision.tags,
      metadata: {
        source: "auto-capture",
        confidence: decision.confidence,
        toolName: tool,
        ...(key.sessionProject !== undefined && {
          sessionProject: key.sessionProject,
        }),
      },
    });
  }
  if (failurePayload) await sendObservation(deps.sidecar, failurePayload);
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/** Run the after-tool phases. Never throws; `pending` never rejects. */
export async function afterTool(
  deps: ToolAfterDeps,
  result: ToolResult,
): Promise<AfterToolResult> {
  const done: Promise<void> = Promise.resolve();
  try {
    const tool = result.tool;
    const args = result.args ?? {};
    const workspace = deps.roots.workspace;
    const state = deps.registry.get(result.sessionID);
    const filePaths = toolFilePaths(tool, args, workspace);
    const issues: string[] = [];
    let shouldBlock = false;

    for (const filePath of QUALITY_TOOLS.includes(tool) ? filePaths : []) {
      const ext = filePath.slice(filePath.lastIndexOf("."));
      if (!TS_EXTENSIONS.includes(ext)) continue;
      if (fileIssues(deps, state, filePath, issues)) shouldBlock = true;
      // tsc/eslint/prettier are on-demand only (quality_report MCP tool).
      if (issues.length > 0) {
        await hostLog(
          deps,
          shouldBlock ? "error" : "warn",
          `Quality issues in ${filePath}:\n\n${issues.map((i) => `- ${i}`).join("\n")}`,
        );
        if (shouldBlock)
          return {
            block: `[Sentinal] Blocking due to critical issues:\n${issues.join("\n")}`,
            pending: done,
          };
      }
    }

    if (!MEMORY_TOOLS.includes(tool)) return { pending: done };

    const command = typeof args.command === "string" ? args.command : undefined;
    const workdir =
      typeof args.workdir === "string" && args.workdir !== ""
        ? resolve(workspace, args.workdir)
        : workspace;
    const bashOutput =
      BASH_TOOLS.includes(tool) && typeof result.output === "string"
        ? result.output
        : undefined;

    const pending = (async () => {
      try {
        await monitorContext(deps, state, result.sessionID);
        for (const p of filePaths.length > 0 ? filePaths : [undefined])
          await trackTdd(deps, state, tool, p, bashOutput, command, workdir);
        await captureMemory(
          deps,
          state,
          result,
          filePaths,
          [...issues],
          shouldBlock,
          command,
          workdir,
        );
      } catch (e) {
        debugLog(`async post-tool work failed: ${errorMessage(e)}`);
      }
    })();
    return { pending };
  } catch (e) {
    debugLog(`afterTool failed: ${errorMessage(e)}`);
    return { pending: done };
  }
}
