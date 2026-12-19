/**
 * `NotificationStorage` over Postgres (Phase 4, D1). Creation is idempotent
 * per `(tenant, uid)`; read state is one `notification_reads` row per
 * subject. A project's list is its own rows plus the namespace-global rows
 * (`project_id IS NULL`) of the project's namespace.
 */
import type { SQL } from "bun";
import type {
  Notification,
  NotificationCreate,
} from "../../../protocol/server-notifications.js";
import type {
  NotificationCreateResult,
  NotificationTarget,
} from "../server-types.js";
import type { ProjectScope, Scope } from "../types.js";
import { ms, num, pgArray, withScope } from "./tx.js";

export async function createNotification(
  sql: SQL,
  scope: Scope,
  target: NotificationTarget,
  n: NotificationCreate,
): Promise<NotificationCreateResult> {
  return withScope(sql, scope, async (tx) => {
    const [r] = await tx`INSERT INTO notifications
        (tenant_id, namespace, project_id, uid, type, title, message, source, spec_slug, author)
      VALUES (${scope.tenantId}, ${target.namespace}, ${target.projectId}, ${n.uid}::uuid,
              ${n.type}, ${n.title}, ${n.message ?? null}, ${n.source ?? null},
              ${n.specSlug ?? null}, ${scope.subject})
      ON CONFLICT (tenant_id, uid) DO NOTHING RETURNING id`;
    if (r) return { id: num(r.id), status: "created" };
    const [prev] = await tx`SELECT id FROM notifications
      WHERE uid = ${n.uid}::uuid AND namespace = ${target.namespace}
        AND project_id IS NOT DISTINCT FROM ${target.projectId}::text`;
    return prev
      ? { id: num(prev.id), status: "replayed" }
      : { status: "uid_conflict" };
  });
}

interface NotificationRowPg {
  id: string;
  uid: string;
  type: Notification["type"];
  title: string;
  message: string | null;
  source: string | null;
  spec_slug: string | null;
  namespace: string;
  project_id: string | null;
  author: string;
  created_at: Date;
  read: boolean;
}

const toNotification = (r: NotificationRowPg): Notification => ({
  id: num(r.id),
  uid: r.uid,
  type: r.type,
  title: r.title,
  message: r.message,
  source: r.source,
  specSlug: r.spec_slug,
  namespace: r.namespace,
  projectId: r.project_id,
  author: r.author,
  createdAt: ms(r.created_at) ?? 0,
  read: r.read,
});

/** Rows for a project (`projectId` set) or a namespace's global rows (null). */
async function list(
  sql: SQL,
  scope: Scope,
  namespace: string,
  projectId: string | null,
  q: { unread: boolean; limit: number },
): Promise<Notification[]> {
  return withScope(sql, scope, async (tx) => {
    const rows =
      await tx`SELECT n.id, n.uid::text AS uid, n.type, n.title, n.message,
        n.source, n.spec_slug, n.namespace, n.project_id, n.author, n.created_at,
        (r.subject IS NOT NULL) AS read
      FROM notifications n
      LEFT JOIN notification_reads r
        ON r.notification_id = n.id AND r.subject = ${scope.subject}
      WHERE ((${projectId}::text IS NOT NULL AND n.project_id = ${projectId})
             OR (n.project_id IS NULL AND n.namespace = ${namespace}))
        AND (NOT ${q.unread}::boolean OR r.subject IS NULL)
      ORDER BY n.created_at DESC, n.id DESC LIMIT ${q.limit}`;
    return rows.map(toNotification);
  });
}

export function listNotifications(
  sql: SQL,
  ps: ProjectScope,
  q: { unread: boolean; limit: number },
): Promise<Notification[]> {
  return list(sql, ps, ps.namespace, ps.projectId, q);
}

export function listNamespaceNotifications(
  sql: SQL,
  scope: Scope,
  namespace: string,
  q: { unread: boolean; limit: number },
): Promise<Notification[]> {
  return list(sql, scope, namespace, null, q);
}

export async function markRead(
  sql: SQL,
  scope: Scope,
  ids: readonly number[],
  namespaces: "*" | ReadonlySet<string>,
  projects: "*" | ReadonlySet<string> = "*",
): Promise<number> {
  if (ids.length === 0) return 0;
  return withScope(sql, scope, async (tx) => {
    const all = namespaces === "*";
    const nsList = all ? [] : [...namespaces];
    const allP = projects === "*";
    const pList = allP ? [] : [...projects];
    const r =
      await tx`INSERT INTO notification_reads (tenant_id, notification_id, subject)
      SELECT ${scope.tenantId}, n.id, ${scope.subject} FROM notifications n
      WHERE n.id = ANY(${pgArray(sql, ids, "BIGINT")})
        AND (${all}::boolean OR n.namespace = ANY(${pgArray(sql, nsList, "TEXT")}))
        AND (${allP}::boolean OR n.project_id IS NULL
             OR n.project_id = ANY(${pgArray(sql, pList, "TEXT")}))
      ON CONFLICT DO NOTHING RETURNING notification_id`;
    return r.length;
  });
}
