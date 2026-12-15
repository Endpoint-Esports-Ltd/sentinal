/**
 * Engine idle decisions — compaction autocontinue and the stop decision.
 *
 * Moved from the V1 plugin's `session.idle` event and
 * `compaction.autocontinue` hook. `idleDecision` is PURE: it decides, it never
 * nudges. The V1 adapter turns a block into a warn log (advisory); the V2
 * adapter enforces it with a bounded number of synthetic nudges per
 * `fingerprint`.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import type { SidecarClient } from "../../sidecar/client.js";
import { findActivePlan } from "../../spec/detect.js";
import {
  resolveStopDecision,
  type LivenessProbe,
} from "../../spec/ownership.js";
import {
  handleCompactionAutocontinue,
  type CompactionAutocontinueResult,
} from "../compaction-autocontinue.js";
import type { PluginRoots } from "./helpers.js";
import { debugLog, errorMessage, type EngineHost } from "./host.js";
import type { InstanceState, SessionRegistry } from "./state.js";

/** The sidecar calls the idle decisions make. */
export type IdleSidecar = Pick<
  SidecarClient,
  "touchSession" | "getCurrentSpec" | "isSessionAlive" | "listActiveTddStates"
>;

/** A subset of the engine deps (`LifecycleDeps` is assignable). */
export interface IdleDeps {
  sidecar: IdleSidecar | null;
  host: EngineHost;
  roots: PluginRoots;
  registry: SessionRegistry;
  instance?: InstanceState;
}

export interface IdleOptions {
  /** Authoritative liveness (e.g. built from the host's session list). */
  livenessProbe?: LivenessProbe;
  /** Background work the session is waiting on (V2 `experimental.idle`). */
  background?: readonly unknown[];
}

export interface IdleDecision {
  block: boolean;
  reason?: string;
  /** `plan path | status | completed/total` — present when blocking. */
  fingerprint?: string;
}

/**
 * Liveness window (ms) for `host.listSessions`. Mirrors
 * `src/opencode/session-liveness.ts` (inlined there to stay out of the memory
 * module graph). Keep in sync with `SESSION_LIVENESS_WINDOW_MS`.
 */
const SESSION_LIVENESS_WINDOW_MS = 45 * 60 * 1000;

/** A probe from the host's session list, or undefined when unavailable. */
async function hostLivenessProbe(
  host: EngineHost,
): Promise<LivenessProbe | undefined> {
  if (!host.listSessions) return undefined;
  try {
    const sessions = await host.listSessions();
    if (!sessions) return undefined;
    const cutoff = Date.now() - SESSION_LIVENESS_WINDOW_MS;
    const alive = new Set(
      sessions
        .filter((s) => typeof s.updatedAt === "number" && s.updatedAt >= cutoff)
        .map((s) => s.id),
    );
    return (id) => alive.has(id);
  } catch {
    return undefined;
  }
}

/**
 * After compaction: pause on RED (this workspace's rows, or rows of foreign
 * projects THIS session touched), else inject the spec resume directive.
 * Both roots are passed: WORKSPACE filters TDD cycles on disk, IDENTITY keys
 * the spec lookup — they differ in any linked worktree and must not be
 * swapped. Never throws.
 */
export async function autocontinue(
  deps: IdleDeps,
  sessionID: string,
): Promise<CompactionAutocontinueResult> {
  try {
    const touchedProjects = deps.registry.get(sessionID).touchedProjects;
    // handleCompactionAutocontinue only calls listActiveTddStates and
    // getCurrentSpec, both in IdleSidecar.
    return await handleCompactionAutocontinue(
      deps.sidecar as SidecarClient | null,
      {
        identity: deps.roots.identity,
        workspace: deps.roots.workspace,
        touchedProjects,
      },
    );
  } catch (e) {
    debugLog(`compaction.autocontinue error: ${errorMessage(e)}`);
    return { shouldContinue: true, context: [] };
  }
}

/**
 * Session-aware stop decision. Only blocks when THIS session owns the plan
 * (or it's unowned/orphaned/owned by a dead session). Never blocks for a
 * different live session's plan, nor while the session has background work.
 *
 * Store-free by design: the engine does NOT import MemoryStore (that pulls
 * the SQLite driver/sqlite-vec/@xenova into the plugin bundle and crashes OpenCode
 * load on machines with node_modules in ~/.config/opencode/). Ownership +
 * liveness are resolved via the host and the sidecar instead.
 */
export async function idleDecision(
  deps: IdleDeps,
  sessionID: string,
  opts: IdleOptions = {},
): Promise<IdleDecision> {
  const { sidecar, roots } = deps;
  if (sessionID) sidecar?.touchSession(sessionID).catch(() => {});

  // Let a session yield to its own background work (commit 4046c73).
  if (opts.background && opts.background.length > 0) return { block: false };

  // Liveness: prefer an injected/host probe (authoritative); fall back to
  // the sidecar's store-side isSessionAlive.
  let livenessProbe: LivenessProbe | undefined =
    opts.livenessProbe ?? (await hostLivenessProbe(deps.host));

  // Ownership: read the current spec's owner from the sidecar (store-free).
  let ownerLookup:
    ((specId: string, projectPath: string) => string | null) | undefined;
  const aliveCache = new Map<string, boolean>();
  const projectIdentity = roots.identity;
  try {
    if (sidecar) {
      const current = await sidecar.getCurrentSpec(projectIdentity);
      const ownerId = current?.sessionId ?? null;
      const currentSpecId = current?.id ?? null;
      // Only vouch for ownerId when BOTH match the spec resolveStopDecision
      // actually resolved:
      //   • specId    — the sidecar's current spec vs findActivePlan's. If
      //     they diverge (multiple plans / post-switch race) → null.
      //   • projectPath — the CANONICAL project key the decision resolved
      //     vs the one this owner was prefetched for. `specs.id` is the
      //     bare plan filename, so without this a same-named plan in
      //     another project would be vouched for by THIS project's owner.
      //     ⛔ Must not be dropped: resolveStopDecision PREFERS this
      //     callback over its own project-scoped SQL, so for OpenCode the
      //     scoping exists ONLY here.
      // Either mismatch → null → orphaned → fail-safe block, never a
      // wrong-owner ALLOW.
      ownerLookup = (specId: string, projectPath: string) =>
        specId === currentSpecId && projectPath === projectIdentity
          ? ownerId
          : null;
      // When no SDK probe, prime a sidecar-backed liveness fallback.
      if (!livenessProbe && ownerId) {
        aliveCache.set(ownerId, await sidecar.isSessionAlive(ownerId));
        livenessProbe = (id) => aliveCache.get(id) === true;
      }
    }
  } catch {
    /* ownerLookup stays undefined → resolveStopDecision fail-safe blocks */
  }

  // ⛔ WORKTREE-LOCAL ON PURPOSE. Plan discovery must stay scoped to the
  // checkout this session is standing in — using the canonical identity
  // here would make two sessions in two worktrees block on each other's
  // plans (docs/plans/2026-06-10-multi-plan-session-tracking.md:60-66).
  const decision = resolveStopDecision({
    searchDir: roots.workspace,
    currentSessionId: sessionID ?? "",
    store: null,
    ownerLookup,
    livenessProbe,
  });
  if (!decision.block) return { block: false };

  const active = findActivePlan(roots.workspace);
  const tasks = active?.spec.tasks ?? [];
  const completed = tasks.filter((t) => t.status === "complete").length;
  const fingerprint = active
    ? `${active.filePath}|${active.spec.status}|${completed}/${tasks.length}`
    : undefined;
  return { block: true, reason: decision.reason, fingerprint };
}
