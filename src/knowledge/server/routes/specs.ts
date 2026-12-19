/**
 * Spec index/history routes (Phase 4, D1), under a project:
 *   GET  /v1/projects/{pid}/specs                    list (read)
 *   GET  /v1/projects/{pid}/specs/{slug}             one spec (read)
 *   PUT  /v1/projects/{pid}/specs/{slug}             idempotent snapshot (write)
 *   POST /v1/projects/{pid}/specs/{slug}/events      append by uid (write)
 *   GET  /v1/projects/{pid}/specs/{slug}/events      newest first (read)
 *   GET  /v1/projects/{pid}/specs/{slug}/metrics     sidecar `SpecMetricsData` shape (read)
 *
 * Spec writes never assign a project (only observation create does), so an
 * unassigned project is the same 404 as an unknown one.
 */
import {
  SpecEventsQuerySchema,
  SpecEventsRequestSchema,
  SpecSlugSchema,
  SpecSnapshotSchema,
  type SpecMetricsResponse,
} from "../../protocol/server-specs.js";
import type { Route, RouteCtx } from "../app.js";
import {
  errorResponse,
  json,
  parseBody,
  parseValue,
  queryObject,
} from "../http.js";
import { resolveProject, type Access } from "../project-access.js";

const PID = "(?<pid>[^/]+)";
const SLUG = "(?<slug>[^/]+)";
const at = (suffix: string) =>
  new RegExp(`^/v1/projects/${PID}/specs${suffix}$`);

const notFound = () => errorResponse("NOT_FOUND", 404);

/** Validate the slug, then resolve the project for `action`. */
async function access(
  ctx: RouteCtx,
  action: "read" | "write",
): Promise<Access & { slug?: string }> {
  let slug: string | undefined;
  if (ctx.params.slug !== undefined) {
    const s = SpecSlugSchema.safeParse(ctx.params.slug);
    if (!s.success) return { ok: false, res: notFound() };
    slug = s.data;
  }
  const a = await resolveProject(
    ctx.deps.storage,
    ctx.principal,
    ctx.params.pid!,
    action,
  );
  return a.ok ? { ...a, slug } : a;
}

export const specRoutes: Route[] = [
  {
    method: "GET",
    path: at(""),
    async handle(ctx) {
      const a = await access(ctx, "read");
      if (!a.ok) return a.res;
      return json({ specs: await ctx.deps.storage.listSpecs(a.ps) });
    },
  },
  {
    method: "GET",
    path: at(`/${SLUG}`),
    async handle(ctx) {
      const a = await access(ctx, "read");
      if (!a.ok) return a.res;
      const spec = await ctx.deps.storage.getSpec(a.ps, a.slug!);
      return spec ? json(spec) : notFound();
    },
  },
  {
    method: "PUT",
    path: at(`/${SLUG}`),
    async handle(ctx) {
      const a = await access(ctx, "write");
      if (!a.ok) return a.res;
      const body = await parseBody(ctx.req, SpecSnapshotSchema);
      if (!body.ok) return body.res;
      const status = await ctx.deps.storage.upsertSpec(
        a.ps,
        a.slug!,
        body.value,
      );
      return json({ slug: a.slug, status }, status === "created" ? 201 : 200);
    },
  },
  {
    method: "POST",
    path: at(`/${SLUG}/events`),
    async handle(ctx) {
      const a = await access(ctx, "write");
      if (!a.ok) return a.res;
      const body = await parseBody(ctx.req, SpecEventsRequestSchema);
      if (!body.ok) return body.res;
      return json(
        await ctx.deps.storage.appendSpecEvents(
          a.ps,
          a.slug!,
          body.value.events,
        ),
      );
    },
  },
  {
    method: "GET",
    path: at(`/${SLUG}/events`),
    async handle(ctx) {
      const a = await access(ctx, "read");
      if (!a.ok) return a.res;
      const q = parseValue(queryObject(ctx.url), SpecEventsQuerySchema);
      if (!q.ok) return q.res;
      return json({
        events: await ctx.deps.storage.specEvents(a.ps, a.slug!, q.value),
      });
    },
  },
  {
    method: "GET",
    path: at(`/${SLUG}/metrics`),
    async handle(ctx) {
      const a = await access(ctx, "read");
      if (!a.ok) return a.res;
      const spec = await ctx.deps.storage.getSpec(a.ps, a.slug!);
      const body: SpecMetricsResponse = spec
        ? {
            spec: {
              title: spec.title,
              status: spec.status,
              startedAt: spec.startedAt ?? null,
              completedAt: spec.completedAt ?? null,
            },
            tasks: spec.tasks.map((t) => ({
              position: t.position,
              title: t.title,
              status: t.status,
              startedAt: t.startedAt ?? null,
              completedAt: t.completedAt ?? null,
            })),
          }
        : { spec: null, tasks: [] };
      return json(body);
    },
  },
];
