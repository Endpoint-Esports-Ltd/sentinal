/**
 * `knowledge push` backfill (Phase 6, Task 11): enqueue EVERY never-remote
 * local row of one project — including rows below its sync watermark, which
 * the routine sweep never touches — as idempotent creates (the uid makes a
 * repeat a server `replayed`). Rows already queued or dead-lettered are
 * skipped (a dead letter is only ever requeued by the operator, D4).
 * `dryRun` writes nothing: no uid assignment, no enqueue — counts only.
 */
import type { Database } from "bun:sqlite";
import {
  ensureObservationUid,
  type SweepDeps,
  type SyncState,
} from "./drain.js";
import type { OutboxStore } from "./outbox.js";

export interface BackfillCounts {
  queued: number;
  alreadyRemote: number;
  alreadyQueued: number;
  deadLettered: number;
}

export interface BackfillDeps {
  db: Database;
  outbox: OutboxStore;
  payloadFor: SweepDeps["payloadFor"];
  bindingFor?: SweepDeps["bindingFor"];
}

export function backfillProject(
  d: BackfillDeps,
  state: SyncState,
  opts: { dryRun?: boolean } = {},
): BackfillCounts {
  const counts: BackfillCounts = {
    queued: 0,
    alreadyRemote: 0,
    alreadyQueued: 0,
    deadLettered: 0,
  };
  const rows = d.db
    .prepare(
      "SELECT id, uid, remote_id FROM observations WHERE project_path = ? ORDER BY id",
    )
    .all(state.projectPath) as Array<{
    id: number;
    uid: string | null;
    remote_id: number | null;
  }>;
  for (const row of rows) {
    if (row.remote_id !== null) {
      counts.alreadyRemote++;
      continue;
    }
    const uid = opts.dryRun ? row.uid : ensureObservationUid(d.db, row.id);
    if (uid && d.outbox.hasCreate(state.route, uid)) {
      counts.alreadyQueued++;
      continue;
    }
    if (uid && d.outbox.isDeadLettered(state.route, uid)) {
      counts.deadLettered++;
      continue;
    }
    if (opts.dryRun) {
      counts.queued++;
      continue;
    }
    const payload = uid ? d.payloadFor(row.id, uid, state) : null;
    if (!uid || !payload) continue;
    const binding = d.bindingFor?.(state) ?? undefined;
    d.outbox.enqueueCreate({
      route: state.route,
      projectId: state.projectId,
      uid,
      payload,
      localId: row.id,
      ...(binding ? { binding } : {}),
    });
    counts.queued++;
  }
  return counts;
}
