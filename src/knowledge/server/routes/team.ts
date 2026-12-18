/**
 * D11 team routes (Phase 4):
 *   POST /v1/projects/{pid}/observations/{id}/share    {shared} — write; any
 *        reader of the row may curate it (team rows; a private row is the
 *        author's own)
 *   POST /v1/projects/{pid}/observations/{id}/promote  private → team, author only
 *
 * A row the caller cannot see is `NOT_FOUND`; promote of a visible row by
 * someone other than its author is `FORBIDDEN`. The timeline `author`
 * filter lives on the timeline route (observations.ts).
 */
import { ShareRequestSchema } from "../../protocol/server-team.js";
import type { Route, RouteCtx } from "../app.js";
import { errorResponse, json, parseBody } from "../http.js";
import { resolveProject } from "../project-access.js";

const at = (suffix: string) =>
  new RegExp(
    `^/v1/projects/(?<pid>[^/]+)/observations/(?<id>[0-9]+)${suffix}$`,
  );

const notFound = () => errorResponse("NOT_FOUND", 404);

function idOf(ctx: RouteCtx): number | null {
  const id = Number(ctx.params.id);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

const write = (ctx: RouteCtx) =>
  resolveProject(ctx.deps.storage, ctx.principal, ctx.params.pid!, "write");

export const teamRoutes: Route[] = [
  {
    method: "POST",
    path: at("/share"),
    async handle(ctx) {
      const id = idOf(ctx);
      if (id === null) return notFound();
      const body = await parseBody(ctx.req, ShareRequestSchema);
      if (!body.ok) return body.res;
      const a = await write(ctx);
      if (!a.ok) return a.res;
      const r = await ctx.deps.storage.setShared(a.ps, id, body.value.shared);
      return r === "not_found" ? notFound() : json({ id, status: r });
    },
  },
  {
    method: "POST",
    path: at("/promote"),
    async handle(ctx) {
      const id = idOf(ctx);
      if (id === null) return notFound();
      const a = await write(ctx);
      if (!a.ok) return a.res;
      const r = await ctx.deps.storage.promote(a.ps, id);
      if (r === "not_found") return notFound();
      if (r === "forbidden") return errorResponse("FORBIDDEN", 403);
      return json({ id, status: r });
    },
  },
];
