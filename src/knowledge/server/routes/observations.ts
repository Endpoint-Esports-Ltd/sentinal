/**
 * Observation routes: create, get by ids (a pure read), usage, patch,
 * delete, timeline, stats.
 * `author` always comes from the principal (the create schema is strict, so
 * a client-sent `author` is a 400); `visibility` is required (D11).
 */
import {
  GetObservationsQuerySchema,
  ObservationCreateSchema,
  ObservationPatchSchema,
  TimelineQuerySchema,
  UsageRequestSchema,
} from "../../protocol/index.js";
import type { Route, RouteCtx } from "../app.js";
import {
  errorResponse,
  json,
  parseBody,
  parseValue,
  queryObject,
} from "../http.js";
import {
  LSN_HEADER,
  TimelineAuthorQuerySchema,
} from "../../protocol/server-team.js";
import { resolveProject } from "../project-access.js";

const PID = "(?<pid>[^/]+)";
const at = (suffix: string) => new RegExp(`^/v1/projects/${PID}${suffix}$`);

function read(ctx: RouteCtx) {
  return resolveProject(
    ctx.deps.storage,
    ctx.principal,
    ctx.params.pid!,
    "read",
  );
}

function observationId(ctx: RouteCtx): number | null {
  const id = Number(ctx.params.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const notFound = () => errorResponse("NOT_FOUND", 404);

/**
 * The commit LSN of a write that just committed (read AFTER the storage
 * call returned), or null without WAL access (in-memory storage).
 */
async function commitLsn(ctx: RouteCtx): Promise<string | null> {
  return ctx.deps.wal ? ctx.deps.wal.currentLsn() : null;
}

const lsnHeaders = (lsn: string | null): Record<string, string> =>
  lsn ? { [LSN_HEADER]: lsn } : {};

export const observationRoutes: Route[] = [
  {
    method: "POST",
    path: at("/observations"),
    async handle(ctx) {
      const body = await parseBody(ctx.req, ObservationCreateSchema);
      if (!body.ok) return body.res;
      const { namespace: hint, ...input } = body.value;
      const access = await resolveProject(
        ctx.deps.storage,
        ctx.principal,
        ctx.params.pid!,
        "write",
        { assign: true, hint, displayName: input.displayName },
      );
      if (!access.ok) return access.res;
      const r = await ctx.deps.storage.createObservation(access.ps, input);
      if (r.status === "uid_conflict")
        return errorResponse("UID_CONFLICT", 409);
      if (r.status === "created") ctx.deps.queue?.wake();
      const lsn = await commitLsn(ctx);
      return json(
        {
          id: r.observation.id,
          uid: r.observation.uid,
          status: r.status,
          ...(lsn ? { lsn } : {}),
        },
        r.status === "created" ? 201 : 200,
        lsnHeaders(lsn),
      );
    },
  },
  {
    method: "GET",
    path: at("/observations"),
    async handle(ctx) {
      const q = parseValue(queryObject(ctx.url), GetObservationsQuerySchema);
      if (!q.ok) return q.res;
      const access = await read(ctx);
      if (!access.ok) return access.res;
      const observations = await ctx.deps.storage.getObservations(
        access.ps,
        q.value.ids,
      );
      return json({ observations });
    },
  },
  {
    // Search hits the client used (reads never count): use count,
    // last-used time, D11 auto-promotion. Invisible ids are not counted.
    method: "POST",
    path: at("/usage"),
    async handle(ctx) {
      const b = await parseBody(ctx.req, UsageRequestSchema);
      if (!b.ok) return b.res;
      const access = await read(ctx);
      if (!access.ok) return access.res;
      const marked = await ctx.deps.storage.markUsed(access.ps, b.value.ids);
      return json({ marked });
    },
  },
  {
    method: "PATCH",
    path: at("/observations/(?<id>[^/]+)"),
    async handle(ctx) {
      const patch = await parseBody(ctx.req, ObservationPatchSchema);
      if (!patch.ok) return patch.res;
      const access = await resolveProject(
        ctx.deps.storage,
        ctx.principal,
        ctx.params.pid!,
        "write",
      );
      if (!access.ok) return access.res;
      const id = observationId(ctx);
      if (id === null) return notFound();
      const r = await ctx.deps.storage.updateObservation(
        access.ps,
        id,
        patch.value,
      );
      if (r === "not_found") return notFound();
      if (r === "forbidden") {
        return errorResponse("FORBIDDEN", 403, {
          detail: "only the author can change visibility",
        });
      }
      ctx.deps.queue?.wake();
      const lsn = await commitLsn(ctx);
      return json(
        { id, status: "updated", ...(lsn ? { lsn } : {}) },
        200,
        lsnHeaders(lsn),
      );
    },
  },
  {
    method: "DELETE",
    path: at("/observations/(?<id>[^/]+)"),
    async handle(ctx) {
      const access = await resolveProject(
        ctx.deps.storage,
        ctx.principal,
        ctx.params.pid!,
        "write",
      );
      if (!access.ok) return access.res;
      const id = observationId(ctx);
      if (id === null) return notFound();
      const r = await ctx.deps.storage.deleteObservation(access.ps, id);
      if (r !== "ok") return notFound();
      const lsn = await commitLsn(ctx);
      return new Response(null, { status: 204, headers: lsnHeaders(lsn) });
    },
  },
  {
    method: "GET",
    path: at("/timeline"),
    async handle(ctx) {
      const q = parseValue(
        queryObject(ctx.url),
        TimelineQuerySchema.extend(TimelineAuthorQuerySchema.shape),
      );
      if (!q.ok) return q.res;
      const access = await read(ctx);
      if (!access.ok) return access.res;
      const observations = await ctx.deps.storage.timeline(access.ps, q.value);
      return json({ observations });
    },
  },
  {
    method: "GET",
    path: at("/stats"),
    async handle(ctx) {
      const access = await read(ctx);
      if (!access.ok) return access.res;
      return json(await ctx.deps.storage.stats(access.ps));
    },
  },
];
