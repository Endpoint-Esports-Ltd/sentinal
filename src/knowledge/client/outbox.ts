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
 */
import { Database } from "bun:sqlite";
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { ensureOutboxTable } from "../../memory/migrations-v17.js";

export type OutboxKind = "create" | "patch" | "delete";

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
}

interface RawRow {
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
}

/** Fields an `ObservationCreate` can carry (a patch merges into them). */
const CREATE_FIELDS = new Set([
  "title",
  "content",
  "tags",
  "filePaths",
  "metadata",
  "citations",
  "visibility",
]);

/** `next_attempt_at` of a parked row: never due, still counted. */
export const PARKED = Number.MAX_SAFE_INTEGER;
const MAX_BACKOFF_MS = 10 * 60 * 1000;

export interface Target {
  route: string;
  projectId: string;
  uid?: string | null;
  targetRemoteId?: number | null;
}

function toRow(r: RawRow): OutboxRow {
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
  };
}

export class OutboxStore {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  private find(kind: OutboxKind, t: Target): OutboxRow | null {
    const r = this.db
      .prepare(
        `SELECT * FROM outbox WHERE route = ? AND kind = ?
           AND COALESCE(uid, '') = ? AND COALESCE(target_remote_id, 0) = ?`,
      )
      .get(t.route, kind, t.uid ?? "", t.targetRemoteId ?? 0) as RawRow | null;
    return r ? toRow(r) : null;
  }

  private insert(
    kind: OutboxKind,
    t: Target,
    payload: Record<string, unknown>,
    localId: number | null = null,
  ): void {
    const now = this.now();
    this.db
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
  }): void {
    this.insert("create", input, input.payload, input.localId ?? null);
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
    return (
      this.db
        .prepare(
          "SELECT * FROM outbox WHERE next_attempt_at <= ? ORDER BY id LIMIT ?",
        )
        .all(now, limit) as RawRow[]
    ).map(toRow);
  }

  all(): OutboxRow[] {
    return (
      this.db.prepare("SELECT * FROM outbox ORDER BY id").all() as RawRow[]
    ).map(toRow);
  }

  parked(): OutboxRow[] {
    return (
      this.db
        .prepare("SELECT * FROM outbox WHERE next_attempt_at >= ? ORDER BY id")
        .all(PARKED) as RawRow[]
    ).map(toRow);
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
  return { store: new OutboxStore(db, input.now), separate: db };
}
