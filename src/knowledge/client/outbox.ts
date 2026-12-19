/**
 * Knowledge outbox (D2 of the master plan, Phase 5): writes that could not
 * reach the server, kept durably until a drain sends them.
 *
 * Location: the V17 `outbox` table in the memory DB (the local Sentinal
 * home), or `<SENTINAL_KNOWLEDGE_OUTBOX_DIR>/outbox.db` (mode 0600, WAL) when
 * that override is set — e.g. a persistent volume that outlives a job.
 * Every enqueue is a committed SQLite write before it returns.
 *
 * Rules (plan "Design Rules → Outbox rules"):
 * - one `create` per `(route, uid)`; one `patch` and one `delete` per target
 *   (`uid` or `target_remote_id`);
 * - a patch of a queued create is merged into its payload (fields a create
 *   cannot carry stay a separate patch); a patch of a queued patch merges;
 * - a delete of a queued create cancels it and its patches; otherwise it
 *   supersedes the target's patches.
 *
 * Phase 6 (security carry-over): every new row records a `Binding` — the
 * server url, principal scope and project it was queued for — in V18's
 * `knowledge_outbox_binding`; a merge keeps the existing binding. The
 * drainer re-checks it (`dead-letter.ts`). A dead-lettered create is never
 * re-swept, and deleting its handle cancels it.
 */
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ensureOutboxTable } from "../../memory/migrations-v17.js";
import { ensureOutboxSyncTables } from "../../memory/migrations-v18.js";

import {
  toRow,
  type Binding,
  type OutboxKind,
  type OutboxRow,
  type RawRow,
} from "./outbox-row.js";

export type { Binding, OutboxKind, OutboxRow } from "./outbox-row.js";

/** Fields an `ObservationCreate` can carry (a patch merges into them). */
const CREATE_FIELDS = new Set([
  "title",
  "content",
  "tags",
  "filePaths",
  "metadata",
  "citations",
  "visibility",
  // Phase 6: sharing a still-queued create (create-only, never a patch field).
  "shared",
]);

/** `next_attempt_at` of a parked row: never due, still counted. */
export const PARKED = Number.MAX_SAFE_INTEGER;
const MAX_BACKOFF_MS = 10 * 60 * 1000;

export interface Target {
  route: string;
  projectId: string;
  uid?: string | null;
  targetRemoteId?: number | null;
  binding?: Binding;
}

export class OutboxStore {
  /** V18 tables present (bindings, dead letters). */
  readonly bound: boolean;
  private readonly select: string;

  constructor(
    readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {
    this.bound =
      db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'knowledge_outbox_binding'",
        )
        .get() !== null;
    this.select = this.bound
      ? `SELECT o.*, b.url AS b_url, b.scope AS b_scope, b.project_key AS b_project_key,
           b.project_id AS b_project_id, b.namespace AS b_namespace
         FROM outbox o LEFT JOIN knowledge_outbox_binding b ON b.outbox_id = o.id`
      : "SELECT o.* FROM outbox o";
  }

  private rows(where: string, ...args: Array<string | number>): OutboxRow[] {
    return (
      this.db.prepare(`${this.select} ${where}`).all(...args) as RawRow[]
    ).map(toRow);
  }

  private find(kind: OutboxKind, t: Target): OutboxRow | null {
    return (
      this.rows(
        `WHERE o.route = ? AND o.kind = ?
           AND COALESCE(o.uid, '') = ? AND COALESCE(o.target_remote_id, 0) = ?`,
        t.route,
        kind,
        t.uid ?? "",
        t.targetRemoteId ?? 0,
      )[0] ?? null
    );
  }

  private insert(
    kind: OutboxKind,
    t: Target,
    payload: Record<string, unknown>,
    localId: number | null = null,
  ): void {
    const now = this.now();
    const res = this.db
      .prepare(
        `INSERT OR IGNORE INTO outbox
           (route, project_id, kind, uid, target_remote_id, payload, local_id, next_attempt_at, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        t.route,
        t.projectId,
        kind,
        t.uid ?? null,
        t.targetRemoteId ?? null,
        JSON.stringify(payload),
        localId,
        now,
        now,
      );
    if (res.changes === 1 && t.binding && this.bound) {
      const b = t.binding;
      this.db
        .prepare(
          `INSERT OR REPLACE INTO knowledge_outbox_binding
             (outbox_id, url, scope, project_key, project_id, namespace)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(
          Number(res.lastInsertRowid),
          b.url,
          b.scope,
          b.projectKey,
          b.projectId,
          b.namespace,
        );
    }
  }

  /** A create of `uid` was moved to the dead letters (never re-swept). */
  isDeadLettered(route: string, uid: string): boolean {
    if (!this.bound) return false;
    return (
      this.db
        .prepare(
          "SELECT 1 FROM knowledge_dead_letter WHERE route = ? AND uid = ? AND kind = 'create'",
        )
        .get(route, uid) !== null
    );
  }

  private setPayload(id: number, payload: Record<string, unknown>): void {
    this.db
      .prepare("UPDATE outbox SET payload = ? WHERE id = ?")
      .run(JSON.stringify(payload), id);
  }

  enqueueCreate(input: {
    route: string;
    projectId: string;
    uid: string;
    payload: Record<string, unknown>;
    localId?: number | null;
    binding?: Binding;
  }): void {
    this.db.transaction(() =>
      this.insert("create", input, input.payload, input.localId ?? null),
    )();
  }

  enqueuePatch(input: Target & { patch: Record<string, unknown> }): void {
    this.db.transaction(() => {
      let rest = input.patch;
      const create = input.uid ? this.find("create", input) : null;
      if (create) {
        const merged = { ...create.payload };
        rest = {};
        for (const [k, v] of Object.entries(input.patch)) {
          if (CREATE_FIELDS.has(k)) merged[k] = v;
          else rest[k] = v;
        }
        this.setPayload(create.id, merged);
        if (Object.keys(rest).length === 0) return;
      }
      const existing = this.find("patch", input);
      if (existing)
        this.setPayload(existing.id, { ...existing.payload, ...rest });
      else this.insert("patch", input, rest);
    })();
  }

  /** `cancelled`: the create was still queued, nothing will be sent. */
  enqueueDelete(input: Target): "cancelled" | "queued" {
    return this.db.transaction(() => {
      const create = input.uid ? this.find("create", input) : null;
      if (!create && input.uid && this.isDeadLettered(input.route, input.uid)) {
        this.db
          .prepare(
            "DELETE FROM knowledge_dead_letter WHERE route = ? AND uid = ?",
          )
          .run(input.route, input.uid);
        return "cancelled" as const;
      }
      const del = this.db.prepare("DELETE FROM outbox WHERE id = ?");
      const patch = this.find("patch", input);
      if (patch) del.run(patch.id);
      if (create) {
        del.run(create.id);
        return "cancelled" as const;
      }
      this.insert("delete", input, {});
      return "queued" as const;
    })();
  }

  hasCreate(route: string, uid: string): boolean {
    return this.find("create", { route, projectId: "", uid }) !== null;
  }

  due(limit: number, now = this.now()): OutboxRow[] {
    return this.rows(
      "WHERE o.next_attempt_at <= ? ORDER BY o.id LIMIT ?",
      now,
      limit,
    );
  }

  all(): OutboxRow[] {
    return this.rows("ORDER BY o.id");
  }

  parked(): OutboxRow[] {
    return this.rows("WHERE o.next_attempt_at >= ? ORDER BY o.id", PARKED);
  }

  pendingCreates(route?: string, projectId?: string): OutboxRow[] {
    return this.all().filter(
      (r) =>
        r.kind === "create" &&
        (route === undefined || r.route === route) &&
        (projectId === undefined || r.projectId === projectId),
    );
  }

  count(): number {
    return (
      this.db.prepare("SELECT COUNT(*) AS n FROM outbox").get() as { n: number }
    ).n;
  }

  markSent(id: number): void {
    this.db.prepare("DELETE FROM outbox WHERE id = ?").run(id);
  }

  markFailed(
    id: number,
    error: string,
    opts: { random?: () => number } = {},
  ): void {
    const row = this.db
      .prepare("SELECT attempts FROM outbox WHERE id = ?")
      .get(id) as { attempts: number } | null;
    if (!row) return;
    const attempts = row.attempts + 1;
    const cap = Math.min(MAX_BACKOFF_MS, 1000 * 2 ** attempts);
    const delay = Math.round(
      cap / 2 + ((opts.random ?? Math.random)() * cap) / 2,
    );
    this.db
      .prepare(
        "UPDATE outbox SET attempts = ?, last_error = ?, next_attempt_at = ? WHERE id = ?",
      )
      .run(attempts, error.slice(0, 500), this.now() + delay, id);
  }

  /** A request the server refused: kept and counted, never retried. */
  park(id: number, error: string): void {
    this.db
      .prepare(
        "UPDATE outbox SET attempts = attempts + 1, last_error = ?, next_attempt_at = ? WHERE id = ?",
      )
      .run(error.slice(0, 500), PARKED, id);
  }

  /** Make every non-parked row due now (reconnect, explicit flush). */
  wake(): void {
    this.db
      .prepare(
        "UPDATE outbox SET next_attempt_at = ? WHERE next_attempt_at < ?",
      )
      .run(this.now(), PARKED);
  }
}

export interface OpenOutboxInput {
  memoryDb: Database;
  env: Record<string, string | undefined>;
  now?: () => number;
}

/** The outbox: memory DB by default, `<dir>/outbox.db` when overridden. */
export function openOutbox(input: OpenOutboxInput): {
  store: OutboxStore;
  separate: Database | null;
} {
  const dir = input.env.SENTINAL_KNOWLEDGE_OUTBOX_DIR?.trim();
  if (!dir) {
    ensureOutboxTable(input.memoryDb);
    ensureOutboxSyncTables(input.memoryDb);
    return {
      store: new OutboxStore(input.memoryDb, input.now),
      separate: null,
    };
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, "outbox.db");
  const db = new Database(file, { create: true });
  try {
    chmodSync(file, 0o600);
  } catch {
    /* best-effort on filesystems without modes */
  }
  db.run("PRAGMA journal_mode = WAL");
  db.run("PRAGMA busy_timeout = 5000");
  ensureOutboxTable(db);
  ensureOutboxSyncTables(db);
  return { store: new OutboxStore(db, input.now), separate: db };
}
