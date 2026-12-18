/**
 * Retrieval routes: search, batch search (≤ 8, one query-embedding call),
 * context (rendered index of the top hits) and session-context (ETag/304).
 */
import { renderContextIndex } from "../../../retrieval/index.js";
import {
  BatchSearchRequestSchema,
  ContextQuerySchema,
  SearchRequestSchema,
  SessionContextRequestSchema,
  type ErrorCode,
} from "../../protocol/index.js";
import type { Route, RouteCtx } from "../app.js";
import { json, parseBody, parseValue, queryObject } from "../http.js";
import { resolveProject } from "../project-access.js";
import { cachedSearch } from "../search/cached.js";
import { embedBatch } from "../search/pipeline.js";
import { buildServerSessionContext, sessionEtag } from "../session-context.js";

const at = (suffix: string) =>
  new RegExp(`^/v1/projects/(?<pid>[^/]+)${suffix}$`);

const read = (ctx: RouteCtx, pid = ctx.params.pid!) =>
  resolveProject(ctx.deps.storage, ctx.principal, pid, "read");

function errorCodeOf(res: Response): ErrorCode {
  return res.status === 403 ? "FORBIDDEN" : "PROJECT_NOT_FOUND";
}

export const contextRoutes: Route[] = [
  {
    method: "POST",
    path: at("/search"),
    async handle(ctx) {
      const body = await parseBody(ctx.req, SearchRequestSchema);
      if (!body.ok) return body.res;
      const access = await read(ctx);
      if (!access.ok) return access.res;
      const r = await cachedSearch(ctx.state.results, {
        storage: ctx.deps.storage,
        embedder: ctx.deps.embedder(),
        ps: access.ps,
        req: body.value,
        now: ctx.now,
        metrics: ctx.state.metrics,
      });
      const t = performance.now();
      const res = json(r);
      ctx.state.metrics.searchStage.observe(
        { stage: "serialize", plan: "any" },
        (performance.now() - t) / 1000,
      );
      return res;
    },
  },
  {
    method: "POST",
    path: /^\/v1\/search\/batch$/,
    async handle(ctx) {
      const body = await parseBody(ctx.req, BatchSearchRequestSchema);
      if (!body.ok) return body.res;
      const embedder = ctx.deps.embedder();
      const queries = body.value.queries;
      const vectors = await embedBatch(
        embedder,
        queries.map((q) => q.query),
      );
      const results = [];
      // Sequential: each query is authorized and run on its own.
      for (const [i, { projectId, ...req }] of queries.entries()) {
        const access = await read(ctx, projectId);
        if (!access.ok) {
          results.push({ error: errorCodeOf(access.res) });
          continue;
        }
        results.push(
          await cachedSearch(ctx.state.results, {
            metrics: ctx.state.metrics,
            storage: ctx.deps.storage,
            embedder,
            ps: access.ps,
            req,
            queryVector: vectors[i] ?? null,
            now: ctx.now,
          }),
        );
      }
      return json({ results });
    },
  },
  {
    method: "GET",
    path: at("/context"),
    async handle(ctx) {
      const q = parseValue(queryObject(ctx.url), ContextQuerySchema);
      if (!q.ok) return q.res;
      const access = await read(ctx);
      if (!access.ok) return access.res;
      const r = await cachedSearch(ctx.state.results, {
        metrics: ctx.state.metrics,
        storage: ctx.deps.storage,
        embedder: ctx.deps.embedder(),
        ps: access.ps,
        req: { query: q.value.query, limit: q.value.limit },
        now: ctx.now,
      });
      const items = r.results.map(({ score: _s, ...o }) => o);
      return json({
        text: renderContextIndex(items, { now: ctx.now }),
        items,
        ...(r.degraded ? { degraded: r.degraded } : {}),
      });
    },
  },
  {
    method: "POST",
    path: at("/session-context"),
    async handle(ctx) {
      const body = await parseBody(ctx.req, SessionContextRequestSchema);
      if (!body.ok) return body.res;
      const access = await read(ctx);
      if (!access.ok) return access.res;
      const { storage, config } = ctx.deps;
      const embedder = ctx.deps.embedder();
      const [generation, pendingEmbeddings] = await Promise.all([
        storage.generation(access.ps),
        storage.pendingEmbeddings(access.ps),
      ]);
      const etag = sessionEtag({
        generation,
        subject: ctx.principal.subject,
        inputs: body.value,
        cfg: { exactMax: config.exactMaxRows, model: config.model.modelKey },
        degraded: !embedder,
        pendingEmbeddings,
        now: ctx.now,
      });
      if (ctx.req.headers.get("if-none-match") === etag) {
        return new Response(null, { status: 304, headers: { etag } });
      }
      const out = await buildServerSessionContext({
        storage,
        embedder,
        ps: access.ps,
        req: body.value,
        now: ctx.now,
      });
      return json(out, 200, { etag });
    },
  },
];
