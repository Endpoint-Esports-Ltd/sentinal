/**
 * Admin maintenance and cross-project search (Phase 4):
 *   POST /v1/projects/{pid}/admin/maintain        decay | prune | stats (admin)
 *   POST /v1/projects/{pid}/admin/purge-private   D11 compliance purge (admin)
 *   POST /v1/projects/{pid}/admin/canary          recall canary (admin; 503
 *                                                 MODEL_NOT_READY before warm)
 *   POST /v1/search/related                       fan-out over ≤ 20 projects
 *
 * Maintenance acts only on rows the admin can see; the purge deletes the
 * project's private rows of any author and answers with a count only.
 *
 * Related search: a target counts only when its (alias-resolved) project is
 * assigned to exactly the namespace given AND the caller may read it;
 * anything else — unknown, forbidden, mismatched — is `{unknown: true}`,
 * identically. One query embedding serves every target; results are merged
 * round-robin (scores of different searches are not comparable, like the
 * local `memory_search({scope: "related"})`).
 */
import {
  MaintainRequestSchema,
  PurgeRequestSchema,
  RelatedSearchRequestSchema,
  type RelatedSearchResponse,
} from "../../protocol/server-admin.js";
import type { Route, RouteCtx } from "../app.js";
import { runRecallCanary } from "../canary.js";
import { errorResponse, json, parseBody } from "../http.js";
import { resolveProject } from "../project-access.js";
import { cachedSearch } from "../search/cached.js";
import { embedQuery } from "../search/pipeline.js";

const at = (suffix: string) =>
  new RegExp(`^/v1/projects/(?<pid>[^/]+)/admin${suffix}$`);

const admin = (ctx: RouteCtx) =>
  resolveProject(ctx.deps.storage, ctx.principal, ctx.params.pid!, "admin");

type Hit = RelatedSearchResponse["results"][number];

/** Interleave per-target lists, first hit per (project, id) wins. */
export function mergeRoundRobin(lists: Hit[][], limit: number): Hit[] {
  const out: Hit[] = [];
  const seen = new Set<string>();
  for (let i = 0; out.length < limit; i++) {
    let any = false;
    for (const list of lists) {
      const h = list[i];
      if (!h) continue;
      any = true;
      const k = `${h.projectId}:${h.id}`;
      if (seen.has(k)) continue;
      seen.add(k);
      out.push(h);
      if (out.length >= limit) break;
    }
    if (!any) break;
  }
  return out;
}

export const adminMaintenanceRoutes: Route[] = [
  {
    method: "POST",
    path: at("/maintain"),
    async handle(ctx) {
      const body = await parseBody(ctx.req, MaintainRequestSchema);
      if (!body.ok) return body.res;
      const a = await admin(ctx);
      if (!a.ok) return a.res;
      return json(await ctx.deps.storage.maintain(a.ps, body.value));
    },
  },
  {
    method: "POST",
    path: at("/purge-private"),
    async handle(ctx) {
      const body = await parseBody(ctx.req, PurgeRequestSchema);
      if (!body.ok) return body.res;
      const a = await admin(ctx);
      if (!a.ok) return a.res;
      const deleted = await ctx.deps.storage.purgePrivate(a.ps, body.value);
      return json({ deleted });
    },
  },
  {
    method: "POST",
    path: at("/canary"),
    async handle(ctx) {
      const a = await admin(ctx);
      if (!a.ok) return a.res;
      const embedder = ctx.deps.embedder();
      if (!embedder) return errorResponse("MODEL_NOT_READY", 503);
      return json(
        await runRecallCanary({
          storage: ctx.deps.storage,
          embedder,
          ps: a.ps,
          metrics: ctx.state.metrics,
          log: ctx.deps.log,
        }),
      );
    },
  },
  {
    method: "POST",
    path: /^\/v1\/search\/related$/,
    async handle(ctx) {
      const body = await parseBody(ctx.req, RelatedSearchRequestSchema);
      if (!body.ok) return body.res;
      const { targets, query, limit, types } = body.value;
      const embedder = ctx.deps.embedder();
      const queryVector = await embedQuery(embedder, query);
      const status: RelatedSearchResponse["targets"] = {};
      const lists: Hit[][] = [];
      for (const t of targets) {
        const a = await resolveProject(
          ctx.deps.storage,
          ctx.principal,
          t.projectId,
          "read",
        );
        if (!a.ok || a.ps.namespace !== t.namespace) {
          status[t.projectId] ??= { unknown: true };
          continue;
        }
        status[t.projectId] = { ok: true };
        const r = await cachedSearch(ctx.state.results, {
          metrics: ctx.state.metrics,
          storage: ctx.deps.storage,
          embedder,
          ps: a.ps,
          req: { query, limit, types },
          queryVector,
          now: ctx.now,
        });
        lists.push(
          r.results.map((h) => ({
            ...h,
            projectId: t.projectId,
            namespace: a.ps.namespace,
          })),
        );
      }
      return json({ results: mergeRoundRobin(lists, limit), targets: status });
    },
  },
];
