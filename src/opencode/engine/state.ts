/**
 * Engine per-session state.
 *
 * OpenCode V1 runs one plugin instance per session; OpenCode V2 runs ONE
 * instance per location serving many concurrent sessions. Everything that the
 * V1 plugin kept in closure variables (`eventBuffer`, `notificationDigest`,
 * `toolCallCount`, `seenFailureParts`, `touchedProjects`, `foreignContext`)
 * therefore lives here, keyed by session id, in a bounded LRU registry.
 *
 * Instance-wide state (sidecar client, roots, the observation-queue drain
 * flag) is NOT per-session — see `InstanceState`.
 *
 * ⛔ Bundled into both plugin bundles: never import anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */

import { EventBuffer } from "../../memory/capture-buffer.js";
import {
  createForeignContext,
  type ForeignContext,
} from "../foreign-context.js";

/** Default registry bound (sessions kept per plugin instance). */
export const DEFAULT_MAX_SESSIONS = 64;

/** Bound for a session's seen-failure-part set; oldest ids are evicted first. */
export const MAX_SEEN_FAILURE_PARTS = 500;

/** Events kept per session for error→fix capture. */
export const EVENT_BUFFER_SIZE = 20;

/** `.sentinal/compact-state.json` (written to the WORKSPACE root only). */
export interface CompactState {
  activePlan: string | null;
  memoryContext: string | null;
  timestamp: string;
  cwd: string;
}

/**
 * Unread-notification digest of one session. Surfaced (and marked read, per
 * id) once, then re-injected on every turn: the system prompt is rebuilt each
 * turn, so a one-shot push would vanish after turn 1.
 */
export interface NotificationDigest {
  text: string | null;
}

/** Enforcing stop-guard bookkeeping (V2): nudges sent for one fingerprint. */
export interface NudgeState {
  /** `plan path | status | completed/total` of the last nudge, or null. */
  fingerprint: string | null;
  /** Nudges sent for `fingerprint` (loop guard: at most 3). */
  count: number;
}

export interface SessionState {
  /** The session's id (updated when an eager id is adopted). */
  sessionID: string;
  /** True when the host reported a parent session (subagent). */
  isSubagent: boolean;
  /** Recent tool events for error→fix capture. */
  eventBuffer: EventBuffer;
  /** null until computed for this session. */
  notificationDigest: NotificationDigest | null;
  /** Tool calls seen (context-usage checks run every N calls). */
  toolCallCount: number;
  /** Thrown-failure parts already captured — ⛔ keyed by part id, never callID. */
  seenFailureParts: Set<string>;
  /** Foreign project identities touched — their RED rows pause autocontinue. */
  touchedProjects: Set<string>;
  /** Foreign rules (kept every turn) + queued one-turn hints. */
  foreignContext: ForeignContext;
  nudge: NudgeState;
}

/** State shared by every session of one plugin instance. */
export interface InstanceState {
  /** True while the offline observation queue is being drained. */
  draining: boolean;
}

export function createInstanceState(): InstanceState {
  return { draining: false };
}

export function createSessionState(sessionID: string): SessionState {
  return {
    sessionID,
    isSubagent: false,
    eventBuffer: new EventBuffer(EVENT_BUFFER_SIZE),
    notificationDigest: null,
    toolCallCount: 0,
    seenFailureParts: new Set(),
    touchedProjects: new Set(),
    foreignContext: createForeignContext(),
    nudge: { fingerprint: null, count: 0 },
  };
}

/**
 * Record a failure part id. Returns false when it was already seen (skip it),
 * true when it is new. Bounded by `MAX_SEEN_FAILURE_PARTS`.
 */
export function rememberFailurePart(
  state: SessionState,
  partID: string,
): boolean {
  if (state.seenFailureParts.has(partID)) return false;
  state.seenFailureParts.add(partID);
  if (state.seenFailureParts.size > MAX_SEEN_FAILURE_PARTS) {
    const oldest = state.seenFailureParts.values().next().value;
    if (oldest !== undefined) state.seenFailureParts.delete(oldest);
  }
  return true;
}

export interface SessionRegistryOptions {
  /** Maximum sessions kept (default `DEFAULT_MAX_SESSIONS`). */
  max?: number;
  /** Called with each evicted (least recently touched) session. */
  onEvict?: (state: SessionState) => void;
}

/**
 * Bounded LRU map of session id → `SessionState`. `get` creates and touches;
 * `peek` neither creates nor touches. The most recently touched session is
 * never evicted (eviction happens only after the touch, oldest first).
 */
export class SessionRegistry {
  readonly max: number;
  private readonly onEvict?: (state: SessionState) => void;
  // Map iteration order is insertion order: re-inserting on touch keeps the
  // least recently touched session first.
  private readonly sessions = new Map<string, SessionState>();

  constructor(opts: SessionRegistryOptions = {}) {
    const max = opts.max ?? DEFAULT_MAX_SESSIONS;
    if (!Number.isInteger(max) || max < 1)
      throw new Error(`SessionRegistry: max must be a positive integer`);
    this.max = max;
    this.onEvict = opts.onEvict;
  }

  /** Get (creating if needed) a session's state and mark it most recent. */
  get(sessionID: string): SessionState {
    let state = this.sessions.get(sessionID);
    if (state) {
      this.sessions.delete(sessionID);
    } else {
      state = createSessionState(sessionID);
    }
    this.sessions.set(sessionID, state);
    this.evict();
    return state;
  }

  /** A session's state without creating it or changing recency. */
  peek(sessionID: string): SessionState | undefined {
    return this.sessions.get(sessionID);
  }

  has(sessionID: string): boolean {
    return this.sessions.has(sessionID);
  }

  delete(sessionID: string): boolean {
    return this.sessions.delete(sessionID);
  }

  /**
   * Move a session's state to a new id (V1 eager placeholder → real id).
   * When `toID` already has state it wins and `fromID` is dropped. Returns
   * the state now under `toID`, or undefined when `fromID` was unknown.
   */
  rename(fromID: string, toID: string): SessionState | undefined {
    const from = this.sessions.get(fromID);
    if (!from) return undefined;
    if (fromID === toID) return this.get(toID);
    this.sessions.delete(fromID);
    if (this.sessions.has(toID)) return this.get(toID);
    from.sessionID = toID;
    this.sessions.set(toID, from);
    this.evict();
    return from;
  }

  /** Session ids, least recently touched first. */
  ids(): string[] {
    return [...this.sessions.keys()];
  }

  get size(): number {
    return this.sessions.size;
  }

  private evict(): void {
    while (this.sessions.size > this.max) {
      const oldest = this.sessions.keys().next().value;
      if (oldest === undefined) return;
      const state = this.sessions.get(oldest);
      this.sessions.delete(oldest);
      if (state) this.onEvict?.(state);
    }
  }
}
