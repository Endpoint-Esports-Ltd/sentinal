/**
 * Notification routes (Phase 4, D1). A uid reused for another target is 409
 * `UID_CONFLICT`:
 *   POST /v1/projects/{pid}/notifications     create, idempotent by uid (write)
 *   GET  /v1/projects/{pid}/notifications     project + namespace-global rows (read)
 *   POST /v1/namespaces/{ns}/notifications    namespace-global create (admin)
 *   GET  /v1/namespaces/{ns}/notifications    namespace-global rows (read)
 *   POST /v1/notifications/read               mark read for the caller
 *
 * Read state is per subject. Mark-read only touches notifications in
 * namespaces the caller can read (and, for a project-restricted token, of
 * its projects or namespace-global), and answers the same for an unknown id as
 * for a hidden one. A namespace the caller cannot read is
 * `NAMESPACE_NOT_FOUND`, exactly like a missing one.
 */
import { NAMESPACE_RE, can } from "../../auth/index.js";
import {
  MarkReadRequestSchema,
  NotificationCreateSchema,
  NotificationListQuerySchema,
} from "../../protocol/server-notifications.js";
import type { Route, RouteCtx } from "../app.js";
import {
  errorResponse,
  json,
  parseBody,
  parseValue,
  queryObject,
} from "../http.js";
import {
  ensureTenantOnce,
  resolveProject,
  scopeOf,
} from "../project-access.js";
import type { NotificationCreateResult } from "../storage/server-types.js";

const PID = "(?<pid>[^/]+)";
const NS = "(?<ns>[^/]+)";

const nsNotFound = () => errorResponse("NAMESPACE_NOT_FOUND", 404);

const created = (r: NotificationCreateResult) =>
  r.status === "uid_conflict"
    ? errorResponse("UID_CONFLICT", 409)
    : json(r, r.status === "created" ? 201 : 200);

/** A namespace the caller can read and that exists, else a response. */
async function readableNs(ctx: RouteCtx): Promise<string | Response> {
  const ns = ctx.params.ns!;
  if (!NAMESPACE_RE.test(ns) || !can(ctx.principal, "read", ns)) {
    return nsNotFound();
  }
  const scope = scopeOf(ctx.principal);
  await ensureTenantOnce(ctx.deps.storage, scope);
  const existing = await ctx.deps.storage.listNamespaces(scope);
  return existing.includes(ns) ? ns : nsNotFound();
}

export const notificationRoutes: Route[] = [
  {
    method: "POST",
    path: new RegExp(`^/v1/projects/${PID}/notifications$`),
    async handle(ctx) {
      const a = await resolveProject(
        ctx.deps.storage,
        ctx.principal,
        ctx.params.pid!,
        "write",
      );
      if (!a.ok) return a.res;
      const body = await parseBody(ctx.req, NotificationCreateSchema);
      if (!body.ok) return body.res;
      return created(
        await ctx.deps.storage.createNotification(
          a.ps,
          { namespace: a.ps.namespace, projectId: a.ps.projectId },
          body.value,
        ),
      );
    },
  },
  {
    method: "GET",
    path: new RegExp(`^/v1/projects/${PID}/notifications$`),
    async handle(ctx) {
      const a = await resolveProject(
        ctx.deps.storage,
        ctx.principal,
        ctx.params.pid!,
        "read",
      );
      if (!a.ok) return a.res;
      const q = parseValue(queryObject(ctx.url), NotificationListQuerySchema);
      if (!q.ok) return q.res;
      return json({
        notifications: await ctx.deps.storage.listNotifications(a.ps, q.value),
      });
    },
  },
  {
    method: "POST",
    path: new RegExp(`^/v1/namespaces/${NS}/notifications$`),
    async handle(ctx) {
      const ns = await readableNs(ctx);
      if (typeof ns !== "string") return ns;
      if (!can(ctx.principal, "admin", ns)) {
        return errorResponse("FORBIDDEN", 403);
      }
      const body = await parseBody(ctx.req, NotificationCreateSchema);
      if (!body.ok) return body.res;
      return created(
        await ctx.deps.storage.createNotification(
          scopeOf(ctx.principal),
          { namespace: ns, projectId: null },
          body.value,
        ),
      );
    },
  },
  {
    method: "GET",
    path: new RegExp(`^/v1/namespaces/${NS}/notifications$`),
    async handle(ctx) {
      const ns = await readableNs(ctx);
      if (typeof ns !== "string") return ns;
      const q = parseValue(queryObject(ctx.url), NotificationListQuerySchema);
      if (!q.ok) return q.res;
      return json({
        notifications: await ctx.deps.storage.listNamespaceNotifications(
          scopeOf(ctx.principal),
          ns,
          q.value,
        ),
      });
    },
  },
  {
    method: "POST",
    path: /^\/v1\/notifications\/read$/,
    async handle(ctx) {
      const body = await parseBody(ctx.req, MarkReadRequestSchema);
      if (!body.ok) return body.res;
      const p = ctx.principal;
      const scope = scopeOf(p);
      await ensureTenantOnce(ctx.deps.storage, scope);
      const readable = new Set(
        (await ctx.deps.storage.listNamespaces(scope)).filter((ns) =>
          can(p, "read", ns),
        ),
      );
      const marked = await ctx.deps.storage.markRead(
        scope,
        body.value.ids,
        readable,
        p.projects,
      );
      return json({ marked });
    },
  },
];
