/**
 * Sentinal Plugin Helpers
 *
 * Extracted helper functions for the OpenCode plugin to keep the
 * main plugin file under the 600-line limit.
 */

import { existsSync, accessSync, constants } from "node:fs";
import {
  resolveProjectIdentity,
  resolveWorkspaceRoot,
} from "../../project/identity.js";
import { logToFile, PLUGIN_LOG_FILE } from "../../utils/file-log.js";
import {
  isScoped,
  type TestRunScope,
  type TestScopeInput,
} from "../../utils/test-run-scope.js";
import {
  resolveFileProject,
  type FileProject,
  type SessionRoots,
} from "../../project/file-project.js";
import {
  groupTestScopeByProject,
  type ProjectTestScope,
} from "../../project/test-scope-projects.js";

// ─── Project Root Resolution ──────────────────────────────────────────────────

export interface ResolveProjectRootResult {
  root: string | null;
  reason?: string;
}

/**
 * Resolve a safe, writable project root from OpenCode plugin context values.
 *
 * OpenCode can pass `/` (filesystem root) as `worktree` or `directory` when
 * launched in a non-git directory. This function tries candidates in priority
 * order (worktree → directory → cwd) and returns the first one that:
 *   - is not the filesystem root (`/`, `\`, or a bare drive letter like `C:\`)
 *   - exists on disk
 *   - is writable by the current user
 *
 * Returns `{ root: null, reason }` when no valid candidate is found, allowing
 * the caller to skip per-project `.sentinal/` writes gracefully.
 *
 * The `opts` parameter allows injecting fake filesystem deps in unit tests.
 */
export function resolveProjectRoot(
  worktree: string | undefined,
  directory: string | undefined,
  opts?: {
    cwd?: () => string;
    exists?: (p: string) => boolean;
    isWritable?: (p: string) => boolean;
  },
): ResolveProjectRootResult {
  const getCwd = opts?.cwd ?? (() => process.cwd());
  const checkExists = opts?.exists ?? existsSync;
  const checkWritable =
    opts?.isWritable ??
    ((p: string) => {
      try {
        accessSync(p, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    });

  // Build deduplicated candidate list in priority order
  const candidates: string[] = [];
  for (const c of [worktree, directory, getCwd()]) {
    if (typeof c === "string" && c.length > 0 && !candidates.includes(c)) {
      candidates.push(c);
    }
  }

  for (const candidate of candidates) {
    // Reject filesystem root — can't safely create .sentinal there
    if (
      candidate === "/" ||
      candidate === "\\" ||
      /^[A-Z]:[\\/]?$/i.test(candidate)
    ) {
      continue;
    }
    if (!checkExists(candidate)) continue;
    if (!checkWritable(candidate)) continue;
    return { root: candidate };
  }

  return {
    root: null,
    reason:
      candidates.length === 0
        ? "No project root candidates provided (worktree, directory, and cwd all empty)"
        : `No writable project root found. Tried: ${candidates.join(", ")}`,
  };
}

export interface PluginRoots extends ResolveProjectRootResult {
  /**
   * The CANONICAL project key — identical for every worktree of a repository.
   * ⛔ STORAGE KEYS ONLY (sidecar session/observation/spec project paths).
   * Guaranteed non-empty: `projectRoot ?? ""` is what wrote empty-key rows
   * into the live database.
   */
  identity: string;
  /**
   * The LOCAL checkout root — the worktree the user is actually editing.
   * ⛔ FILESYSTEM READS/WRITES AND PLAN DISCOVERY ONLY. The stop-guard is
   * deliberately worktree-local; using `identity` there would break the
   * intentional multi-session isolation.
   */
  workspace: string;
}

/**
 * Resolve the plugin's two project roots in one pass.
 *
 * `resolveProjectRoot`'s validity checks (not the filesystem root, exists,
 * writable) still decide whether per-project `.sentinal/` state is usable —
 * that answer stays on `root` and may be `null`. `identity` and `workspace`
 * are derived from it (falling back to the process cwd when it is `null`) and
 * are NEVER empty, so no sidecar call can be keyed by `""`.
 */
export function resolvePluginRoots(
  worktree: string | undefined,
  directory: string | undefined,
  opts?: {
    cwd?: () => string;
    exists?: (p: string) => boolean;
    isWritable?: (p: string) => boolean;
  },
): PluginRoots {
  const base = resolveProjectRoot(worktree, directory, opts);
  const getCwd = opts?.cwd ?? (() => process.cwd());
  // A null root means "no writable per-project state", NOT "no repository" —
  // the cwd still identifies the project for storage purposes.
  const start = base.root ?? getCwd();
  return {
    ...base,
    identity: resolveProjectIdentity(start),
    workspace: resolveWorkspaceRoot(start),
  };
}

// ─── Tool Redirect Hints ──────────────────────────────────────────────────────

const VAGUE_GREP_INDICATORS = [
  /^how\s/i,
  /^what\s/i,
  /^where\s/i,
  /^why\s/i,
  /^find\s.*that/i,
  /\bworks?\b/i,
  /\bhandles?\b/i,
  /\bimplements?\b/i,
];

export function getGrepHint(pattern: string): string | null {
  if (VAGUE_GREP_INDICATORS.some((r) => r.test(pattern))) {
    return "[Hint] This grep pattern looks like a semantic query. Consider using a code search tool or reading relevant files directly.";
  }
  return null;
}

export function getFetchHint(): string {
  return "[Hint] For full page rendering, consider using the MCP web-fetch tool if available.";
}

// ─── Pre-Edit Guidance ────────────────────────────────────────────────────────

interface SidecarLike {
  memorySearch(opts: {
    query: string;
    project: string;
    limit: number;
    recordUse?: boolean;
  }): Promise<
    Array<{
      id: number;
      title: string;
      type: string;
      timestamp: number;
      filePaths: string[];
    }>
  >;
}

/**
 * Query sidecar for file-specific observations and return a guidance hint.
 * Returns null if no relevant observations exist.
 */
export async function getPreEditGuide(
  sidecar: SidecarLike,
  filePath: string,
  projectRoot: string,
): Promise<string | null> {
  try {
    const basename = filePath.split("/").pop() ?? filePath;
    const results = await sidecar.memorySearch({
      query: basename,
      project: projectRoot,
      limit: 10,
      recordUse: true,
    });

    const relevant = results.filter((r) =>
      r.filePaths?.some(
        (fp) =>
          fp === filePath || filePath.endsWith(fp) || fp.endsWith(filePath),
      ),
    );

    if (relevant.length === 0) return null;

    const lines = [`[Sentinal] Context for ${basename}:`];
    for (const hit of relevant.slice(0, 5)) {
      const date = new Date(hit.timestamp).toISOString().split("T")[0];
      lines.push(`- [${hit.type}] ${date}: ${hit.title}`);
    }
    return lines.join("\n");
  } catch {
    return null;
  }
}

// ─── Session Conflict Check ───────────────────────────────────────────────────

interface SessionCheckSidecar {
  getActiveSessions(): Promise<
    Array<{ id: string; assistant: string; projectPath: string }>
  >;
}

/**
 * Check for concurrent sessions on the same project via sidecar.
 * Returns a warning message or null if no conflicts.
 */
export async function checkSessionConflict(
  sidecar: SessionCheckSidecar,
  currentSessionId: string,
  projectRoot: string,
): Promise<string | null> {
  try {
    const sessions = await sidecar.getActiveSessions();
    const others = sessions.filter(
      (s) => s.id !== currentSessionId && s.projectPath === projectRoot,
    );
    if (others.length === 0) return null;

    const descriptions = others.map((s) => `${s.id} (${s.assistant})`);
    return `[Sentinal] Warning: ${others.length} other active session(s) on this project:\n${descriptions.map((d) => `  - ${d}`).join("\n")}\nEdits may conflict.`;
  } catch {
    return null;
  }
}

// ─── TDD Bulk Transition ──────────────────────────────────────────────────────

/**
 * Mirrors `SidecarRoutes.tddTransition` (`src/sidecar/client-routes.ts`).
 * ⛔ Declared locally, so neither tsc nor a mocked test notices when the
 * client's signature changes — keep the two in step by hand.
 */
interface TddTransitionSidecar {
  tddTransition(
    action: "confirm_red" | "confirm_green",
    specId: string | undefined,
    projectPath: string,
    scope?: TestScopeInput,
  ): Promise<{ count: number }>;
}

/**
 * Trigger a bulk TDD state transition via the sidecar, scoped to ONE project.
 *
 * `projectPath` must be the canonical project IDENTITY: the route rejects a
 * missing project (400) rather than sweeping every project on the machine.
 * Never throws into OpenCode — but a failure (including that 400) is written
 * to the plugin debug log instead of being swallowed, so a plumbing miss is
 * visible. Returns the route's `{ count }`, or `null` on failure.
 *
 * `scope` (D1) narrows the transition to the rows covered by the tests that
 * ran; it is forwarded only when non-empty, so an unscoped call is exactly
 * the old 3-argument call.
 */
export async function transitionTddState(
  sidecar: TddTransitionSidecar,
  action: "confirm_red" | "confirm_green",
  projectPath: string,
  specId?: string,
  scope?: TestScopeInput,
): Promise<{ count: number } | null> {
  try {
    if (scope && isScoped(scope)) {
      return await sidecar.tddTransition(action, specId, projectPath, scope);
    }
    return await sidecar.tddTransition(action, specId, projectPath);
  } catch (e) {
    logToFile(
      PLUGIN_LOG_FILE,
      `tdd-transition failed (action=${action}, projectPath=${projectPath}, ` +
        `specId=${specId ?? "none"}): ${e instanceof Error ? e.message : String(e)}`,
    );
    return null;
  }
}

// ─── Cross-project scope (docs/plans/2026-11-05-cross-project-scope.md) ──────

interface TddStateSidecar {
  getTddState(
    filePath: string,
    projectPath?: string,
  ): Promise<{ state: string; hasActiveSpec: boolean }>;
}

/**
 * The TDD guard's lookup under the either-project rule: enforce when the
 * FILE's project or the SESSION's project has an active spec. The state is
 * keyed by file, so it is the same either way. A second request is made only
 * for a foreign file whose own project has no active spec — no sidecar change,
 * so an old sidecar answers both.
 */
export async function tddGuardLookup(
  sidecar: TddStateSidecar,
  filePath: string,
  file: FileProject,
  session: SessionRoots,
): Promise<{ state: string; hasActiveSpec: boolean }> {
  const own = await sidecar.getTddState(filePath, file.identity);
  if (own.hasActiveSpec || !file.foreign) return own;
  const viaSession = await sidecar.getTddState(filePath, session.identity);
  return { state: own.state, hasActiveSpec: viaSession.hasActiveSpec };
}

/**
 * One bulk transition per project the run touched (`groupTestScopeByProject`):
 * named test files/dirs go to their own project; a run naming none is
 * project-wide for the project of the directory it ran in. Returns the groups
 * so the caller can note the foreign projects it touched.
 */
export async function transitionTddStateByProject(
  sidecar: TddTransitionSidecar,
  action: "confirm_red" | "confirm_green",
  run: TestRunScope,
  session: SessionRoots,
  resolve: (p: string, s: SessionRoots) => FileProject = resolveFileProject,
): Promise<ProjectTestScope[]> {
  const groups = groupTestScopeByProject(run, session, resolve);
  for (const g of groups)
    await transitionTddState(sidecar, action, g.identity, undefined, g.scope);
  return groups;
}
