/**
 * Outbox drainer, direct-store sweep and `flushAll` (D2 of the master plan,
 * Phase 5).
 *
 * - `drainOutbox` sends due rows in id order, probing each route even while
 *   it is marked down (`force`). Success deletes the row; a transient failure
 *   backs the row off and skips the rest of that route for this pass;
 *   409 `PROJECT_UNASSIGNED` keeps the row and reports the project; any other
 *   refusal parks the row (kept, counted, never retried); a 404 on a patch or
 *   delete means the target is gone, which is what was asked.
 * - `sweepUnsynced` enqueues rows the sidecar never sent — direct
 *   `MemoryStore` fallbacks — for every routed project above its watermark
 *   (rows written before the project was routed are Phase 6's `push`).
 * - `ensureObservationUid` assigns a row's uid exactly once: a conditional
 *   UPDATE followed by a re-read, so the write path and a concurrent sweep
 *   (even in another process) always send the same uid.
 * - `flushAll({timeoutMs})` = sweep, wake, drain until empty or the deadline:
 *   `{sent, remaining}`. Phase 6's `sentinal knowledge flush` wraps it.
 * - Phase 6 (security): with `check`, every row is re-checked before it is
 *   sent (`dead-letter.ts`): `wait` backs it off unsent, a dead letter is
 *   handed to `deadLetter` and never sent. A dead-lettered create is never
 *   re-swept.
 */
import type { Database } from "bun:sqlite";
import { newUuidV7 } from "../protocol/index.js";
import type {
  ObservationCreate,
  ObservationPatch,
  ObservationWriteResponse,
} from "../protocol/index.js";
import { KnowledgeHttpError, type KnowledgeHttp } from "./http.js";
import type { CheckResult, DeadLetterReason } from "./dead-letter.js";
import type { Binding, OutboxRow, OutboxStore } from "./outbox.js";

export interface DrainDeps {
  outbox: OutboxStore;
  /** The route's client, or null when the route is no longer configured. */
  http: (route: string) => KnowledgeHttp | null;
  /** The server id of a row known by uid (handles), once its create was sent. */
  remoteIdFor: (route: string, uid: string) => number | null;
  onCreated: (row: OutboxRow, res: ObservationWriteResponse) => void;
  onUnassigned: (
    route: string,
    projectId: string,
    err: KnowledgeHttpError,
  ) => void;
  now?: () => number;
  /** Absolute epoch ms after which no new request starts. */
  deadline?: number;
  batch?: number;
  /** Drain-time re-check of the row's binding (Phase 6). */
  check?: (row: OutboxRow) => Promise<CheckResult>;
  /** Move a row that failed the check out of the outbox. */
  deadLetter?: (row: OutboxRow, reason: DeadLetterReason) => void;
  /** Called once per pass after rows were dead-lettered. */
  onDeadLettered?: (rows: Array<{ row: OutboxRow; reason: string }>) => void;
}

export interface DrainResult {
  sent: number;
  failed: number;
  remaining: number;
  deadLettered: number;
}

const REQUEST_TIMEOUT_MS = 5000;

function asError(e: unknown): KnowledgeHttpError {
  return e instanceof KnowledgeHttpError
    ? e
    : new KnowledgeHttpError(
        "NETWORK",
        0,
        e instanceof Error ? e.message : String(e),
      );
}

/** One drain pass over the due rows. Never throws. */
export async function drainOutbox(deps: DrainDeps): Promise<DrainResult> {
  const now = deps.now ?? Date.now;
  const { outbox } = deps;
  let sent = 0;
  let failed = 0;
  const moved: Array<{ row: OutboxRow; reason: string }> = [];
  const stopped = new Set<string>();
  for (const row of outbox.due(deps.batch ?? 200, now())) {
    if (deps.deadline !== undefined && now() >= deps.deadline) break;
    if (stopped.has(row.route)) continue;
    if (deps.check) {
      let verdict: CheckResult;
      try {
        verdict = await deps.check(row);
      } catch {
        verdict = { wait: true };
      }
      if ("deadLetter" in verdict) {
        try {
          deps.deadLetter?.(row, verdict.deadLetter);
          moved.push({ row, reason: verdict.deadLetter });
        } catch {
          outbox.markFailed(row.id, "dead-letter move failed");
        }
        continue;
      }
      if ("wait" in verdict) {
        outbox.markFailed(row.id, "waiting for the project's route");
        continue;
      }
    }
    const http = deps.http(row.route);
    if (!http) continue;
    const left =
      deps.deadline === undefined ? REQUEST_TIMEOUT_MS : deps.deadline - now();
    const opts = {
      force: true,
      timeoutMs: Math.max(50, Math.min(REQUEST_TIMEOUT_MS, left)),
      retries: deps.deadline === undefined ? 2 : 0,
    };
    try {
      if (row.kind === "create") {
        const res = await http.createObservation(
          row.projectId,
          row.payload as ObservationCreate,
          opts,
        );
        deps.onCreated(row, res);
      } else {
        const target =
          row.targetRemoteId ??
          (row.uid ? deps.remoteIdFor(row.route, row.uid) : null);
        if (target === null) {
          // Its create has not been sent yet: wait for it.
          if (!(row.uid && outbox.hasCreate(row.route, row.uid))) {
            outbox.markFailed(
              row.id,
              "waiting for the observation's server id",
            );
          }
          continue;
        }
        if (row.kind === "patch") {
          await http.patchObservation(
            row.projectId,
            target,
            row.payload as ObservationPatch,
            opts,
          );
        } else {
          await http.deleteObservation(row.projectId, target, opts);
        }
      }
      outbox.markSent(row.id);
      sent++;
    } catch (e) {
      const err = asError(e);
      if (row.kind !== "create" && err.status === 404) {
        outbox.markSent(row.id);
        sent++;
        continue;
      }
      failed++;
      if (err.code === "PROJECT_UNASSIGNED") {
        outbox.markFailed(row.id, err.message);
        deps.onUnassigned(row.route, row.projectId, err);
      } else if (err.transient) {
        outbox.markFailed(row.id, err.message);
        stopped.add(row.route);
      } else {
        outbox.park(row.id, err.message);
      }
    }
  }
  if (moved.length > 0) {
    try {
      deps.onDeadLettered?.(moved);
    } catch {
      /* a report must never break the drain */
    }
  }
  return {
    sent,
    failed,
    remaining: outbox.count(),
    deadLettered: moved.length,
  };
}

/** The row's uid, assigning one if it has none. `null`: no such row. */
export function ensureObservationUid(
  db: Database,
  id: number,
  gen: () => string = newUuidV7,
): string | null {
  db.prepare(
    "UPDATE observations SET uid = ? WHERE id = ? AND uid IS NULL",
  ).run(gen(), id);
  const row = db
    .prepare("SELECT uid FROM observations WHERE id = ?")
    .get(id) as { uid: string | null } | null;
  return row?.uid ?? null;
}

export interface SyncState {
  projectPath: string;
  route: string;
  projectId: string;
}

export interface SweepDeps {
  db: Database;
  outbox: OutboxStore;
  /** The create body for a local row, or null to skip it. */
  payloadFor: (
    localId: number,
    uid: string,
    state: SyncState,
  ) => Record<string, unknown> | null;
  /** The binding for rows swept now (Phase 6); absent = unbound. */
  bindingFor?: (state: SyncState) => Binding | null;
}

/** Enqueue routed projects' unsynced rows above their watermark. */
export function sweepUnsynced(deps: SweepDeps): number {
  const { db, outbox } = deps;
  let states: Array<{
    project_path: string;
    route: string;
    project_id: string;
    watermark_id: number;
  }>;
  try {
    states = db
      .prepare(
        "SELECT project_path, route, project_id, watermark_id FROM knowledge_sync_state",
      )
      .all() as typeof states;
  } catch {
    return 0; // pre-V17 DB
  }
  let n = 0;
  for (const s of states) {
    const ids = db
      .prepare(
        `SELECT id FROM observations
          WHERE project_path = ? AND id > ? AND remote_id IS NULL ORDER BY id`,
      )
      .all(s.project_path, s.watermark_id) as Array<{ id: number }>;
    for (const { id } of ids) {
      const uid = ensureObservationUid(db, id);
      if (
        !uid ||
        outbox.hasCreate(s.route, uid) ||
        outbox.isDeadLettered(s.route, uid)
      ) {
        continue;
      }
      const state = {
        projectPath: s.project_path,
        route: s.route,
        projectId: s.project_id,
      };
      const payload = deps.payloadFor(id, uid, state);
      if (!payload) continue;
      const binding = deps.bindingFor?.(state) ?? undefined;
      outbox.enqueueCreate({
        route: s.route,
        projectId: s.project_id,
        uid,
        payload,
        localId: id,
        ...(binding ? { binding } : {}),
      });
      n++;
    }
  }
  return n;
}

export interface FlushDeps extends DrainDeps {
  db?: Database;
  payloadFor?: SweepDeps["payloadFor"];
  bindingFor?: SweepDeps["bindingFor"];
  timeoutMs: number;
}

export interface FlushResult {
  sent: number;
  remaining: number;
  deadLettered: number;
}

/** Sweep, then drain until empty or the timeout. */
export async function flushAll(deps: FlushDeps): Promise<FlushResult> {
  const now = deps.now ?? Date.now;
  const deadline = now() + Math.max(0, deps.timeoutMs);
  if (deps.db && deps.payloadFor) {
    try {
      sweepUnsynced({
        db: deps.db,
        outbox: deps.outbox,
        payloadFor: deps.payloadFor,
        bindingFor: deps.bindingFor,
      });
    } catch {
      /* a failed sweep must not stop the drain */
    }
  }
  deps.outbox.wake();
  let sent = 0;
  let deadLettered = 0;
  for (;;) {
    const r = await drainOutbox({ ...deps, deadline });
    sent += r.sent;
    deadLettered += r.deadLettered;
    if (
      (r.sent === 0 && r.deadLettered === 0) ||
      r.remaining === 0 ||
      now() >= deadline
    ) {
      return { sent, remaining: r.remaining, deadLettered };
    }
  }
}
