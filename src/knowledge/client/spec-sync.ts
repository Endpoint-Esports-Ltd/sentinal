/**
 * Spec sync (Phase 6, D1): push the spec snapshots and events of routed
 * projects to their knowledge server, and read the server's metrics back.
 *
 * State-based, not queued (Deviation 3): `knowledge_spec_sync` keeps, per
 * principal scope and spec, the hash of the last snapshot the server
 * acknowledged and the highest local event id it accepted. A pass PUTs a
 * snapshot whose hash changed and POSTs events above the watermark in
 * batches of 100. Event uids are deterministic UUIDv7s (event time +
 * sha256(projectId|slug|localEventId)), so a lost watermark or a new scope
 * replays as server `duplicates`, never as copies.
 *
 * Paths in titles and event payloads are normalized (D11) before they leave
 * the machine. A 404 (project not assigned — spec writes never assign) skips
 * the project quietly; a transient failure stops that route for this pass.
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { normalizePaths } from "../../retrieval/paths.js";
import {
  MAX_SPEC_EVENTS,
  MAX_SPEC_TASKS,
  SpecSlugSchema,
  type SpecEvent,
  type SpecMetricsResponse,
  type SpecSnapshot,
} from "../protocol/index.js";
import { KnowledgeHttpError, type KnowledgeHttp } from "./http.js";

export interface SpecRoute {
  route: string;
  projectId: string;
  http: KnowledgeHttp;
  scope: string;
}

export interface SpecSyncDeps {
  db: Database;
  /** `$HOME` for path normalization. */
  home: string;
  route(projectKey: string): Promise<SpecRoute | null>;
  now?: () => number;
}

const MAX_PAYLOAD = 16_000;

/** Deterministic UUIDv7 for a local spec event. */
export function eventUid(
  projectId: string,
  slug: string,
  localEventId: number,
  atMs: number,
): string {
  const h = createHash("sha256")
    .update(`${projectId}|${slug}|${localEventId}`)
    .digest("hex");
  const ts = Math.max(0, Math.floor(atMs)).toString(16).padStart(12, "0");
  const variant = ((parseInt(h[3]!, 16) & 0x3) | 0x8).toString(16);
  return [
    ts.slice(-12, -4),
    ts.slice(-4),
    `7${h.slice(0, 3)}`,
    `${variant}${h.slice(4, 7)}`,
    h.slice(7, 19),
  ].join("-");
}

interface SpecRow {
  id: string;
  slug: string;
  title: string;
  status: string;
  type: string | null;
  started_at: number | null;
  completed_at: number | null;
}

function snapshotOf(
  db: Database,
  s: SpecRow,
  norm: (t: string) => string,
): SpecSnapshot {
  const tasks = db
    .prepare(
      `SELECT position, title, status, started_at, completed_at FROM spec_tasks
        WHERE spec_id = ? ORDER BY position LIMIT ?`,
    )
    .all(s.id, MAX_SPEC_TASKS) as Array<{
    position: number;
    title: string;
    status: string;
    started_at: number | null;
    completed_at: number | null;
  }>;
  return {
    title: norm(s.title).slice(0, 500) || s.slug,
    status: s.status.slice(0, 40),
    ...(s.type ? { type: s.type.slice(0, 40) } : {}),
    startedAt: s.started_at,
    completedAt: s.completed_at,
    tasks: tasks.map((t) => ({
      position: t.position,
      title: norm(t.title).slice(0, 1000) || `Task ${t.position}`,
      status: t.status.slice(0, 40),
      startedAt: t.started_at,
      completedAt: t.completed_at,
    })),
  };
}

function normValue(v: unknown, norm: (t: string) => string): unknown {
  if (typeof v === "string") return norm(v);
  if (Array.isArray(v)) return v.map((x) => normValue(x, norm));
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v).map(([k, x]) => [k, normValue(x, norm)]),
    );
  }
  return v;
}

function payloadOf(
  details: string,
  norm: (t: string) => string,
): Record<string, unknown> {
  let p: unknown;
  try {
    p = JSON.parse(details);
  } catch {
    return {};
  }
  if (!p || typeof p !== "object" || Array.isArray(p)) return {};
  const out = normValue(p, norm) as Record<string, unknown>;
  return JSON.stringify(out).length > MAX_PAYLOAD ? { truncated: true } : out;
}

function projectKeys(db: Database, extra?: string): string[] {
  let keys: string[] = [];
  try {
    keys = (
      db
        .prepare("SELECT DISTINCT project_path FROM knowledge_sync_state")
        .all() as Array<{ project_path: string }>
    ).map((r) => r.project_path);
  } catch {
    /* pre-V17 DB */
  }
  if (extra && !keys.includes(extra)) keys.push(extra);
  return keys;
}

type Outcome = "done" | "pending" | "stop";

async function syncOne(
  deps: SpecSyncDeps,
  r: SpecRoute,
  s: SpecRow,
  norm: (t: string) => string,
): Promise<Outcome> {
  const { db } = deps;
  const now = deps.now ?? Date.now;
  const state = db
    .prepare(
      "SELECT snapshot_hash, event_watermark FROM knowledge_spec_sync WHERE scope = ? AND spec_key = ?",
    )
    .get(r.scope, s.id) as {
    snapshot_hash: string | null;
    event_watermark: number;
  } | null;
  const save = (hash: string | null, watermark: number) =>
    db
      .prepare(
        `INSERT INTO knowledge_spec_sync
           (scope, spec_key, route, project_id, slug, snapshot_hash, event_watermark, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(scope, spec_key) DO UPDATE SET
           route = excluded.route, project_id = excluded.project_id,
           snapshot_hash = excluded.snapshot_hash,
           event_watermark = excluded.event_watermark,
           updated_at = excluded.updated_at`,
      )
      .run(r.scope, s.id, r.route, r.projectId, s.slug, hash, watermark, now());
  let hash = state?.snapshot_hash ?? null;
  let watermark = state?.event_watermark ?? 0;
  const snap = snapshotOf(db, s, norm);
  const h = createHash("sha256").update(JSON.stringify(snap)).digest("hex");
  const opts = { force: true, retries: 1, timeoutMs: 5000 };
  try {
    if (h !== hash) {
      await r.http.putSpec(r.projectId, s.slug, snap, opts);
      hash = h;
      save(hash, watermark);
    }
    for (;;) {
      const rows = db
        .prepare(
          `SELECT id, timestamp, event_type, details FROM spec_events
            WHERE spec_id = ? AND id > ? ORDER BY id LIMIT ?`,
        )
        .all(s.id, watermark, MAX_SPEC_EVENTS) as Array<{
        id: number;
        timestamp: number;
        event_type: string;
        details: string;
      }>;
      if (rows.length === 0) break;
      const events: SpecEvent[] = rows.map((e) => ({
        uid: eventUid(r.projectId, s.slug, e.id, e.timestamp),
        type: e.event_type.slice(0, 100),
        payload: payloadOf(e.details, norm),
        at: Math.max(0, e.timestamp),
      }));
      await r.http.postSpecEvents(r.projectId, s.slug, events, opts);
      watermark = rows[rows.length - 1]!.id;
      save(hash, watermark);
      if (rows.length < MAX_SPEC_EVENTS) break;
    }
    return "done";
  } catch (e) {
    const err =
      e instanceof KnowledgeHttpError
        ? e
        : new KnowledgeHttpError("NETWORK", 0, String(e));
    if (err.transient) return "stop";
    return "pending";
  }
}

/** One pass over every routed project's specs (plus `projectKey`). */
export async function syncSpecs(
  deps: SpecSyncDeps,
  opts: { projectKey?: string } = {},
): Promise<{ synced: number; pending: number }> {
  let synced = 0;
  let pending = 0;
  const stopped = new Set<string>();
  for (const key of projectKeys(deps.db, opts.projectKey)) {
    let r: SpecRoute | null;
    try {
      r = await deps.route(key);
    } catch {
      r = null;
    }
    if (!r) continue;
    const specs = deps.db
      .prepare(
        `SELECT id, slug, title, status, type, started_at, completed_at
           FROM specs WHERE project_path = ? ORDER BY id`,
      )
      .all(key) as SpecRow[];
    const norm = (t: string) =>
      normalizePaths(t, { repoRoots: [key], home: deps.home });
    for (const s of specs) {
      if (!SpecSlugSchema.safeParse(s.slug).success) continue;
      if (stopped.has(r.route)) {
        pending++;
        continue;
      }
      const out = await syncOne(deps, r, s, norm);
      if (out === "done") synced++;
      else pending++;
      if (out === "stop") stopped.add(r.route);
    }
  }
  return { synced, pending };
}

/** The server's metrics for a spec of `projectKey`, or null. */
export async function remoteSpecMetrics(
  deps: Pick<SpecSyncDeps, "route">,
  projectKey: string,
  slug: string,
  timeoutMs = 2000,
): Promise<SpecMetricsResponse | null> {
  if (!SpecSlugSchema.safeParse(slug).success) return null;
  try {
    const r = await deps.route(projectKey);
    if (!r) return null;
    const m = await r.http.specMetrics(r.projectId, slug, {
      timeoutMs,
      retries: 0,
    });
    return m.spec ? m : null;
  } catch {
    return null;
  }
}
