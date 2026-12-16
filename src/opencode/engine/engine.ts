/**
 * Engine composition — what both OpenCode plugin adapters share.
 *
 * `createSentinalEngine` resolves the plugin roots, owns the per-session
 * registry and the sidecar connection, and exposes the engine pipelines
 * (tool before/after/failure, model context, compaction, idle) bound to one
 * deps object. Moved from the V1 plugin's init body (`sentinal.ts` init).
 *
 * Session modes:
 *   • `v1-eager` — V1 serves ONE session per plugin instance. An eager
 *     `opencode-<ts>` placeholder session is created at init and replaced by
 *     the real id on `session.created` / `session.updated`.
 *   • `v2-real`  — V2 serves many sessions per instance (one instance per
 *     location). Sidecar sessions are created from real ids only.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { SidecarClient } from "../../sidecar/client.js";
import { getSidecarPidPath } from "../../sidecar/paths.js";
import { getSentinalHome } from "../../memory/db-path.js";
import {
  ensureDashboard,
  getBinaryVersion,
  getSentinalBinPath,
} from "../dashboard-ensure.js";
import { resolvePluginRoots, type PluginRoots } from "./helpers.js";
import {
  debugLog,
  errorMessage,
  type EngineHost,
  type ToolCall,
  type ToolFailure,
  type ToolResult,
} from "./host.js";
import {
  createInstanceState,
  SessionRegistry,
  type InstanceState,
  type SessionState,
} from "./state.js";
import {
  drainObservationQueue,
  onSessionAdopted,
  onSessionCreated,
  onSessionDeleted,
  registerSidecarSession,
  type ProcessControls,
  type SessionInfo,
} from "./lifecycle.js";
import { beforeTool, type BeforeToolResult } from "./tool-before.js";
import { afterTool, type AfterToolResult } from "./tool-after.js";
import { captureToolFailure } from "./tool-failure.js";
import { systemBlocks, systemEntries, type ContextEntry } from "./context.js";
import { compactionContext } from "./compaction.js";
import {
  autocontinue,
  idleDecision,
  type IdleDecision,
  type IdleOptions,
} from "./idle.js";
import type { CompactionAutocontinueResult } from "../compaction-autocontinue.js";

export type SessionMode = "v1-eager" | "v2-real";

export interface EngineOptions {
  /** The host's directory (V1 `directory`; V2 `ctx.location.directory`). */
  directory: string | undefined;
  /** The host's worktree root (V1 `worktree`; V2 the same location). */
  worktree: string | undefined;
  host: EngineHost;
  sessionMode: SessionMode;
  /** Spawn the sidecar / ensure the dashboard at init (default true). */
  autoStart?: boolean;
  /** Override shared-process controls (tests). */
  processes?: ProcessControls;
}

/** The deps object every engine pipeline receives (mutable `sidecar`). */
export interface EngineDeps {
  sidecar: SidecarClient | null;
  host: EngineHost;
  roots: PluginRoots;
  registry: SessionRegistry;
  instance: InstanceState;
  processes?: ProcessControls;
}

export interface SentinalEngine {
  readonly roots: PluginRoots;
  readonly deps: EngineDeps;
  /** Connect the sidecar etc. Never rejects. */
  init(): Promise<void>;
  /** V1: the instance's current session. V2: always null unless set. */
  currentSessionID(): string | null;
  setCurrentSessionID(id: string | null): void;
  session(sessionID: string): SessionState;
  beforeTool(call: ToolCall): Promise<BeforeToolResult>;
  afterTool(result: ToolResult): Promise<AfterToolResult>;
  captureToolFailure(failure: ToolFailure): Promise<boolean>;
  systemBlocks(sessionID: string): Promise<string[]>;
  /** Keyed standing context (OpenCode 2 instruction entries), same texts/order. */
  systemEntries(sessionID: string): Promise<ContextEntry[]>;
  compactionContext(sessionID: string): Promise<string[]>;
  autocontinue(sessionID: string): Promise<CompactionAutocontinueResult>;
  idleDecision(sessionID: string, opts?: IdleOptions): Promise<IdleDecision>;
  /** V1: replaces the current session. V2: registers another session. */
  sessionCreated(info: SessionInfo): Promise<SessionState>;
  /** V1 only: eager placeholder → real id. No-op unless current is eager. */
  sessionAdopted(realID: string): Promise<void>;
  sessionDeleted(sessionID: string): Promise<void>;
}

const EAGER_PREFIX = "opencode-";

/** Spawn a sentinal sub-command if its PID file is stale or missing. */
function autoStartProcess(pidPath: string, ...args: string[]): void {
  if (existsSync(pidPath)) {
    try {
      const pid = parseInt(readFileSync(pidPath, "utf-8").trim(), 10);
      if (!Number.isNaN(pid)) {
        process.kill(pid, 0);
        return;
      }
    } catch {
      /* stale PID */
    }
  }
  const binPath = getSentinalBinPath();
  if (!existsSync(binPath)) return;
  try {
    debugLog(
      `respawn: ${args.join(" ")} (pid file ${existsSync(pidPath) ? "stale" : "missing"})`,
    );
    const c = spawn(binPath, args, { stdio: "ignore", detached: true });
    c.unref();
  } catch {
    /* non-fatal */
  }
}

/**
 * Inline read of `$SENTINAL_HOME/config.json`, fresh on every init: do not
 * import memory/config.ts — it pulls in zod (bundle self-containment) and
 * caches across inits.
 */
function memoryEnabled(): boolean {
  try {
    const cfgPath = join(getSentinalHome(), "config.json");
    if (existsSync(cfgPath)) {
      const raw = JSON.parse(readFileSync(cfgPath, "utf-8"));
      return raw?.memory?.enabled !== false;
    }
  } catch {
    /* invalid JSON */
  }
  return true;
}

async function safeLog(
  host: EngineHost,
  level: "info" | "warn",
  message: string,
): Promise<void> {
  try {
    await host.log(level, message);
  } catch {
    /* host log unavailable */
  }
}

/**
 * V2 runs one plugin instance per location inside ONE server, and the shared
 * sidecar/dashboard serve every location — a single session's deletion must
 * never stop them (the sidecar's own idle retire handles shutdown).
 */
const SHARED_PROCESS_NOOP: ProcessControls = {
  stopDashboard: () => {},
  stopSidecar: () => {},
};

export function createSentinalEngine(opts: EngineOptions): SentinalEngine {
  const roots = resolvePluginRoots(opts.worktree, opts.directory);
  const processes =
    opts.processes ??
    (opts.sessionMode === "v2-real" ? SHARED_PROCESS_NOOP : undefined);
  const deps: EngineDeps = {
    sidecar: null,
    host: opts.host,
    roots,
    registry: new SessionRegistry(),
    instance: createInstanceState(),
    ...(processes ? { processes } : {}),
  };
  let current: string | null = null;
  const eager = opts.sessionMode === "v1-eager";

  async function init(): Promise<void> {
    if (opts.autoStart !== false) {
      try {
        autoStartProcess(getSidecarPidPath(), "sidecar", "start");
      } catch {
        /* non-fatal */
      }
      // Version-aware dashboard ensure. A rejection must NEVER propagate into
      // the plugin loader (an escaped init error fails the whole plugin).
      void (async () => {
        const ver = await getBinaryVersion();
        await ensureDashboard({ currentVersion: ver ?? "unknown" });
      })().catch((e) => {
        debugLog(`init dashboard ensure failed: ${errorMessage(e)}`);
      });
    }

    if (memoryEnabled()) {
      try {
        deps.sidecar = await SidecarClient.connectWithRetry(10, 200);
      } catch {
        /* unavailable */
      }
      if (deps.sidecar) {
        debugLog("Connected to sidecar");
        await drainObservationQueue(deps, "init");
      } else {
        debugLog("Sidecar unavailable — memory features disabled");
      }
    } else {
      debugLog("Memory system disabled via config");
    }

    // Eager session creation (V1 fallback if session.created never fires).
    if (eager) {
      current = `${EAGER_PREFIX}${Date.now()}`;
      deps.registry.get(current);
      try {
        if (deps.sidecar) {
          await registerSidecarSession(deps, current);
          debugLog(`Eager session created: ${current} (sidecar)`);
        }
      } catch (e) {
        debugLog(`Eager session insert failed: ${errorMessage(e)}`);
      }
    }

    if (roots.root === null) {
      await safeLog(
        opts.host,
        "warn",
        `[Sentinal] Per-project state disabled: ${roots.reason}. Session will work, but compact-state and event-buffer will not persist.`,
      );
    }
    await safeLog(
      opts.host,
      "info",
      `Sentinal initialized for: ${roots.root ?? "(no project root)"}`,
    );
  }

  return {
    roots,
    deps,
    init: () =>
      init().catch((e) => {
        debugLog(`engine init failed: ${errorMessage(e)}`);
      }),
    currentSessionID: () => current,
    setCurrentSessionID: (id) => {
      current = id;
    },
    session: (id) => deps.registry.get(id),
    beforeTool: (call) => beforeTool(deps, call),
    afterTool: (result) => afterTool(deps, result),
    captureToolFailure: (failure) => captureToolFailure(deps, failure),
    systemBlocks: (id) => systemBlocks(deps, id),
    systemEntries: (id) => systemEntries(deps, id),
    compactionContext: (id) => compactionContext(deps, id),
    autocontinue: (id) => autocontinue(deps, id),
    idleDecision: (id, o) => idleDecision(deps, id, o),
    async sessionCreated(info) {
      const previousID = eager ? current : null;
      const state = await onSessionCreated(deps, info, { previousID });
      if (eager) current = info.sessionID;
      return state;
    },
    async sessionAdopted(realID) {
      if (!eager || !current?.startsWith(EAGER_PREFIX)) return;
      const previousID = current;
      current = realID;
      await onSessionAdopted(deps, previousID, realID);
    },
    async sessionDeleted(id) {
      await onSessionDeleted(deps, id);
    },
  };
}
