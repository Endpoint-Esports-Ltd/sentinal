/**
 * Drain-time re-check of queued writes (Phase 6, security carry-over from
 * Phase 5's approval): a row is sent only while the server url, the
 * principal scope (tenant + subject) and the project's route, id and
 * namespace are still the ones it was queued for. Otherwise it moves to
 * `knowledge_dead_letter` — a different token may be another tenant, where
 * remote id N is somebody else's row and a create would land the user's
 * data in the wrong tenant.
 *
 * Dead letters are never auto-deleted or auto-requeued. A requeue re-binds
 * the row to the CURRENT state (the drain re-checks it); a patch or delete
 * is only ever requeued onto the same route and project id — its remote id
 * means nothing elsewhere.
 */
import type { Database } from "bun:sqlite";
import type { Binding, OutboxKind, OutboxRow, OutboxStore } from "./outbox.js";

export type { Binding } from "./outbox.js";

/** The project's resolution now, as far as the drain is concerned. */
export type ProjectNow =
  | {
      kind: "routed";
      route: string;
      projectId: string;
      namespace: string | null;
    }
  /** Unresolvable right now (network, ambiguity, unassigned): keep waiting. */
  | { kind: "wait" }
  /** No longer routed at all (local id, server removed from config). */
  | { kind: "gone" };

export type DeadLetterReason =
  | "unbound"
  | "route-removed"
  | "url-changed"
  | "principal-changed"
  | "project-rerouted"
  | "project-id-changed"
  | "namespace-changed"
  | "project-not-routed";

export type CheckResult =
  { ok: true } | { wait: true } | { deadLetter: DeadLetterReason };

const dead = (reason: DeadLetterReason): CheckResult => ({
  deadLetter: reason,
});

export function checkBinding(
  row: Pick<OutboxRow, "route" | "projectId">,
  binding: Binding | null,
  server: { url: string; scope: string } | null,
  project: ProjectNow,
): CheckResult {
  if (!binding) return dead("unbound");
  if (!server) return dead("route-removed");
  if (server.url !== binding.url) return dead("url-changed");
  if (server.scope !== binding.scope) return dead("principal-changed");
  if (project.kind === "wait") return { wait: true };
  if (project.kind === "gone") return dead("project-not-routed");
  if (project.route !== row.route) return dead("project-rerouted");
  if (
    project.projectId !== row.projectId ||
    binding.projectId !== row.projectId
  ) {
    return dead("project-id-changed");
  }
  if (
    binding.namespace !== null &&
    project.namespace !== null &&
    project.namespace !== binding.namespace
  ) {
    return dead("namespace-changed");
  }
  return { ok: true };
}

export interface DeadLetter {
  id: number;
  route: string;
  projectKey: string | null;
  projectId: string;
  namespace: string | null;
  kind: OutboxKind;
  uid: string | null;
  targetRemoteId: number | null;
  localId: number | null;
  url: string | null;
  reason: string;
  queuedAt: number;
  movedAt: number;
}

interface Raw {
  id: number;
  route: string;
  project_key: string | null;
  project_id: string;
  namespace: string | null;
  kind: OutboxKind;
  uid: string | null;
  target_remote_id: number | null;
  payload: string;
  local_id: number | null;
  url: string | null;
  reason: string;
  queued_at: number;
  moved_at: number;
}

const toLetter = (r: Raw): DeadLetter => ({
  id: r.id,
  route: r.route,
  projectKey: r.project_key,
  projectId: r.project_id,
  namespace: r.namespace,
  kind: r.kind,
  uid: r.uid,
  targetRemoteId: r.target_remote_id,
  localId: r.local_id,
  url: r.url,
  reason: r.reason,
  queuedAt: r.queued_at,
  movedAt: r.moved_at,
});

export class DeadLetterStore {
  constructor(
    private readonly db: Database,
    private readonly outbox: OutboxStore,
    private readonly now: () => number = Date.now,
  ) {}

  /** Move a queued row (and its binding) out of the outbox, atomically. */
  move(row: OutboxRow, reason: string): void {
    const b = row.binding;
    this.db.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO knowledge_dead_letter
             (route, project_key, project_id, namespace, kind, uid, target_remote_id,
              payload, local_id, url, scope, reason, queued_at, moved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          row.route,
          b?.projectKey ?? null,
          row.projectId,
          b?.namespace ?? null,
          row.kind,
          row.uid,
          row.targetRemoteId,
          JSON.stringify(row.payload),
          row.localId,
          b?.url ?? null,
          b?.scope ?? null,
          reason,
          row.createdAt,
          this.now(),
        );
      this.db.prepare("DELETE FROM outbox WHERE id = ?").run(row.id);
    })();
  }

  list(): DeadLetter[] {
    return (
      this.db
        .prepare("SELECT * FROM knowledge_dead_letter ORDER BY id")
        .all() as Raw[]
    ).map(toLetter);
  }

  get(id: number): DeadLetter | null {
    const r = this.db
      .prepare("SELECT * FROM knowledge_dead_letter WHERE id = ?")
      .get(id) as Raw | null;
    return r ? toLetter(r) : null;
  }

  count(): number {
    return (
      this.db
        .prepare("SELECT COUNT(*) AS n FROM knowledge_dead_letter")
        .get() as { n: number }
    ).n;
  }

  /** Delete one dead letter (or all with `"all"`); returns how many. */
  drop(id: number | "all"): number {
    const r =
      id === "all"
        ? this.db.prepare("DELETE FROM knowledge_dead_letter").run()
        : this.db
            .prepare("DELETE FROM knowledge_dead_letter WHERE id = ?")
            .run(id);
    return r.changes;
  }

  /**
   * Put a dead letter back into the outbox bound to `target` (the current
   * state). A patch/delete only onto the same route and project id.
   */
  requeue(
    id: number,
    target: { route: string; projectId: string; binding: Binding },
  ): "requeued" | "refused" | "missing" {
    const raw = this.db
      .prepare("SELECT * FROM knowledge_dead_letter WHERE id = ?")
      .get(id) as Raw | null;
    if (!raw) return "missing";
    if (
      raw.kind !== "create" &&
      (target.route !== raw.route || target.projectId !== raw.project_id)
    ) {
      return "refused";
    }
    let payload: Record<string, unknown> = {};
    try {
      payload = JSON.parse(raw.payload) as Record<string, unknown>;
    } catch {
      /* refused by the server later → parked */
    }
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM knowledge_dead_letter WHERE id = ?").run(id);
      const t = {
        route: target.route,
        projectId: target.projectId,
        binding: target.binding,
      };
      if (raw.kind === "create") {
        this.outbox.enqueueCreate({
          ...t,
          uid: raw.uid!,
          payload,
          localId: raw.local_id,
        });
      } else if (raw.kind === "patch") {
        this.outbox.enqueuePatch({
          ...t,
          uid: raw.uid,
          targetRemoteId: raw.target_remote_id,
          patch: payload,
        });
      } else {
        this.outbox.enqueueDelete({
          ...t,
          uid: raw.uid,
          targetRemoteId: raw.target_remote_id,
        });
      }
    })();
    return "requeued";
  }
}
