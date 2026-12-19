/**
 * Handles (D3 of the Phase 5 approval): stable ids ≥ `HANDLE_BASE` handed to
 * callers for routed rows (remote search hits, pending writes), persisted in
 * the V17 `knowledge_handles` table. Local autoincrement ids stay far below
 * `HANDLE_BASE`, so a bare id can never name the wrong row; the server still
 * authorizes every request a handle turns into.
 *
 * Scoped by `principalScope(url, bearer)`: another principal's handle for
 * the same remote row is a different handle.
 */
import type { Database } from "bun:sqlite";
import { HANDLE_BASE } from "../../memory/migrations-v17.js";

export interface HandleRow {
  handle: number;
  scope: string;
  route: string;
  projectId: string;
  remoteId: number | null;
  uid: string | null;
  localId: number | null;
  /** The server deduplicated the write onto an existing row: never DELETE it. */
  shared: boolean;
}

interface Raw {
  handle: number;
  scope: string;
  route: string;
  project_id: string;
  remote_id: number | null;
  uid: string | null;
  local_id: number | null;
  shared: number;
}

const toRow = (r: Raw): HandleRow => ({
  handle: r.handle,
  scope: r.scope,
  route: r.route,
  projectId: r.project_id,
  remoteId: r.remote_id,
  uid: r.uid,
  localId: r.local_id,
  shared: r.shared === 1,
});

/** True for ids in the handle range (never a local observation id). */
export function isHandle(id: number): boolean {
  return Number.isSafeInteger(id) && id >= HANDLE_BASE;
}

export class HandleStore {
  constructor(private readonly db: Database) {}

  private next(): number {
    const r = this.db
      .prepare("SELECT MAX(handle) AS m FROM knowledge_handles")
      .get() as { m: number | null };
    return r.m === null || r.m < HANDLE_BASE ? HANDLE_BASE : r.m + 1;
  }

  private byRemote(scope: string, remoteId: number): Raw | null {
    return this.db
      .prepare(
        "SELECT * FROM knowledge_handles WHERE scope = ? AND remote_id = ?",
      )
      .get(scope, remoteId) as Raw | null;
  }

  private byUid(scope: string, uid: string): Raw | null {
    return this.db
      .prepare("SELECT * FROM knowledge_handles WHERE scope = ? AND uid = ?")
      .get(scope, uid) as Raw | null;
  }

  /** The handle of a remote row (allocated on first sight). */
  forRemote(
    scope: string,
    route: string,
    projectId: string,
    remoteId: number,
    uid?: string | null,
  ): number {
    return this.db.transaction(() => {
      const hit = this.byRemote(scope, remoteId);
      if (hit) return hit.handle;
      if (uid) {
        const pending = this.byUid(scope, uid);
        if (pending) {
          this.db
            .prepare(
              "UPDATE knowledge_handles SET remote_id = ? WHERE handle = ?",
            )
            .run(remoteId, pending.handle);
          return pending.handle;
        }
      }
      const handle = this.next();
      this.db
        .prepare(
          `INSERT INTO knowledge_handles (handle, scope, route, project_id, remote_id, uid)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(handle, scope, route, projectId, remoteId, uid ?? null);
      return handle;
    })();
  }

  /** The handle of a write whose create is still queued. */
  forPending(
    scope: string,
    route: string,
    projectId: string,
    uid: string,
    localId: number | null,
  ): number {
    return this.db.transaction(() => {
      const hit = this.byUid(scope, uid);
      if (hit) return hit.handle;
      const handle = this.next();
      this.db
        .prepare(
          `INSERT INTO knowledge_handles (handle, scope, route, project_id, uid, local_id)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(handle, scope, route, projectId, uid, localId);
      return handle;
    })();
  }

  /** A queued create reached the server. */
  attachRemote(
    route: string,
    uid: string,
    remoteId: number,
    shared: boolean,
  ): void {
    this.db
      .prepare(
        `UPDATE knowledge_handles SET remote_id = ?, shared = MAX(shared, ?)
          WHERE route = ? AND uid = ?`,
      )
      .run(remoteId, shared ? 1 : 0, route, uid);
  }

  remoteIdFor(route: string, uid: string): number | null {
    const r = this.db
      .prepare(
        `SELECT remote_id FROM knowledge_handles
          WHERE route = ? AND uid = ? AND remote_id IS NOT NULL LIMIT 1`,
      )
      .get(route, uid) as { remote_id: number } | null;
    return r?.remote_id ?? null;
  }

  get(handle: number): HandleRow | null {
    const r = this.db
      .prepare("SELECT * FROM knowledge_handles WHERE handle = ?")
      .get(handle) as Raw | null;
    return r ? toRow(r) : null;
  }
}
