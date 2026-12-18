/**
 * `SpecStorage` over Postgres (Phase 4, D1): one snapshot row per
 * `(tenant, project, slug)` and append-only events unique per
 * `(tenant, uid)`. A snapshot identical to the stored one writes nothing and
 * does not bump the project generation (so retries never invalidate caches).
 */
import type { SQL } from "bun";
import type { Spec, SpecSnapshot } from "../../../protocol/server-specs.js";
import { snapshotFingerprint } from "../memory-specs.js";
import type { SpecStorage, StoredSpecEvent } from "../server-types.js";
import type { ProjectScope } from "../types.js";
import { bumpProject } from "./projects.js";
import { json } from "./rows.js";
import { date, ms, withScope } from "./tx.js";

interface SpecRowPg {
  slug: string;
  title: string;
  status: string;
  type: string | null;
  started_at: Date | null;
  completed_at: Date | null;
  tasks: unknown;
  updated_at: Date;
}

const SPEC_COLS =
  "slug, title, status, type, started_at, completed_at, tasks, updated_at";

function toSpec(r: SpecRowPg): Spec {
  return {
    slug: r.slug,
    title: r.title,
    status: r.status,
    ...(r.type !== null ? { type: r.type } : {}),
    startedAt: ms(r.started_at),
    completedAt: ms(r.completed_at),
    tasks: json(r.tasks, []),
    updatedAt: ms(r.updated_at) ?? 0,
  };
}

function normalize(snap: SpecSnapshot) {
  return {
    title: snap.title,
    status: snap.status,
    type: snap.type ?? null,
    startedAt: snap.startedAt ?? null,
    completedAt: snap.completedAt ?? null,
    tasks: (snap.tasks ?? []).map((t) => ({
      position: t.position,
      title: t.title,
      status: t.status,
      startedAt: t.startedAt ?? null,
      completedAt: t.completedAt ?? null,
    })),
  };
}

export async function upsertSpec(
  sql: SQL,
  ps: ProjectScope,
  slug: string,
  snap: SpecSnapshot,
): Promise<"created" | "updated" | "unchanged"> {
  const n = normalize(snap);
  return withScope(sql, ps, async (tx) => {
    const inserted = await tx`INSERT INTO specs
        (tenant_id, project_id, slug, title, status, type, started_at, completed_at, tasks)
      VALUES (${ps.tenantId}, ${ps.projectId}, ${slug}, ${n.title}, ${n.status}, ${n.type},
              ${date(n.startedAt)}, ${date(n.completedAt)}, ${n.tasks}::jsonb)
      ON CONFLICT DO NOTHING RETURNING slug`;
    if (inserted.length > 0) {
      await bumpProject(tx, ps.projectId, 0);
      return "created";
    }
    const [cur] = await tx.unsafe(
      `SELECT ${SPEC_COLS} FROM specs WHERE project_id = $1 AND slug = $2 FOR UPDATE`,
      [ps.projectId, slug],
    );
    const prev = toSpec(cur as SpecRowPg);
    if (snapshotFingerprint(prev) === snapshotFingerprint(n)) {
      return "unchanged";
    }
    await tx`UPDATE specs SET title = ${n.title}, status = ${n.status}, type = ${n.type},
        started_at = ${date(n.startedAt)}, completed_at = ${date(n.completedAt)},
        tasks = ${n.tasks}::jsonb, updated_at = now()
      WHERE project_id = ${ps.projectId} AND slug = ${slug}`;
    await bumpProject(tx, ps.projectId, 0);
    return "updated";
  });
}

export async function getSpec(
  sql: SQL,
  ps: ProjectScope,
  slug: string,
): Promise<Spec | null> {
  return withScope(sql, ps, async (tx) => {
    const [r] = await tx.unsafe(
      `SELECT ${SPEC_COLS} FROM specs WHERE project_id = $1 AND slug = $2`,
      [ps.projectId, slug],
    );
    return r ? toSpec(r as SpecRowPg) : null;
  });
}

export async function listSpecs(sql: SQL, ps: ProjectScope): Promise<Spec[]> {
  return withScope(sql, ps, async (tx) => {
    const rows = await tx.unsafe(
      `SELECT ${SPEC_COLS} FROM specs WHERE project_id = $1 ORDER BY slug`,
      [ps.projectId],
    );
    return (rows as SpecRowPg[]).map(toSpec);
  });
}

export async function appendSpecEvents(
  sql: SQL,
  ps: ProjectScope,
  slug: string,
  events: Parameters<SpecStorage["appendSpecEvents"]>[2],
): Promise<{ inserted: number; duplicates: number }> {
  return withScope(sql, ps, async (tx) => {
    let inserted = 0;
    for (const e of events) {
      const r = await tx`INSERT INTO spec_events
          (tenant_id, project_id, slug, uid, type, payload, at)
        VALUES (${ps.tenantId}, ${ps.projectId}, ${slug}, ${e.uid}::uuid, ${e.type},
                ${e.payload ?? {}}::jsonb, ${new Date(e.at)})
        ON CONFLICT (tenant_id, uid) DO NOTHING RETURNING id`;
      inserted += r.length;
    }
    return { inserted, duplicates: events.length - inserted };
  });
}

export async function specEvents(
  sql: SQL,
  ps: ProjectScope,
  slug: string,
  q: { limit: number; before?: number },
): Promise<StoredSpecEvent[]> {
  return withScope(sql, ps, async (tx) => {
    const before = q.before === undefined ? null : new Date(q.before);
    const rows =
      await tx`SELECT uid::text AS uid, type, payload, at FROM spec_events
      WHERE project_id = ${ps.projectId} AND slug = ${slug}
        AND (${before}::timestamptz IS NULL OR at < ${before}::timestamptz)
      ORDER BY at DESC, id DESC LIMIT ${q.limit}`;
    return rows.map(
      (r: { uid: string; type: string; payload: unknown; at: Date }) => ({
        uid: r.uid,
        type: r.type,
        payload: json(r.payload, {}),
        at: ms(r.at) ?? 0,
      }),
    );
  });
}
