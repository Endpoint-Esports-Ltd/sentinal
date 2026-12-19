/**
 * Outbox row shape and its SQLite mapping (split from `outbox.ts` for
 * length). `binding` comes from V18's `knowledge_outbox_binding` (Phase 6).
 */
export type OutboxKind = "create" | "patch" | "delete";

/** What a queued row was queued for (Phase 6 drain-time re-check). */
export interface Binding {
  url: string;
  scope: string;
  projectKey: string | null;
  projectId: string;
  namespace: string | null;
}

export interface OutboxRow {
  id: number;
  route: string;
  projectId: string;
  kind: OutboxKind;
  uid: string | null;
  targetRemoteId: number | null;
  payload: Record<string, unknown>;
  localId: number | null;
  attempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  createdAt: number;
  binding: Binding | null;
}

export interface RawRow {
  id: number;
  route: string;
  project_id: string;
  kind: OutboxKind;
  uid: string | null;
  target_remote_id: number | null;
  payload: string;
  local_id: number | null;
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  created_at: number;
  b_url?: string | null;
  b_scope?: string | null;
  b_project_key?: string | null;
  b_project_id?: string | null;
  b_namespace?: string | null;
}

export function toRow(r: RawRow): OutboxRow {
  let payload: Record<string, unknown> = {};
  try {
    payload = JSON.parse(r.payload) as Record<string, unknown>;
  } catch {
    /* a corrupt payload is sent as {} and refused by the server → parked */
  }
  return {
    id: r.id,
    route: r.route,
    projectId: r.project_id,
    kind: r.kind,
    uid: r.uid,
    targetRemoteId: r.target_remote_id,
    payload,
    localId: r.local_id,
    attempts: r.attempts,
    nextAttemptAt: r.next_attempt_at,
    lastError: r.last_error,
    createdAt: r.created_at,
    binding:
      r.b_url && r.b_scope && r.b_project_id
        ? {
            url: r.b_url,
            scope: r.b_scope,
            projectKey: r.b_project_key ?? null,
            projectId: r.b_project_id,
            namespace: r.b_namespace ?? null,
          }
        : null,
  };
}
