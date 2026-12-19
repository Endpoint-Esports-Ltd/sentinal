/**
 * Memory Sidecar Routes
 *
 *   POST /observation          add an observation (always the deduped path)
 *   GET  /context?project=     restore memory context for a session
 *   POST /memory/search|timeline|get|update|delete, GET /memory/stats
 *                              MCP delegation
 *   POST /memory/share         share (promote) a knowledge-server handle
 *
 * Dispatched from `handleSidecarRequest` (routes.ts) inside its try/catch.
 */

import { resolve } from "node:path";
import { resolveWorkspaceRoot } from "../project/identity.js";
import type { SidecarContext } from "./server.js";
import { ok, fail, readBody } from "./response.js";
import {
  MISSING_PROJECT_PATH,
  normalizeProjectFilter,
  normalizeProjectKey,
} from "./project-key.js";
import {
  buildVectorStats,
  notifyVectorUnavailableOnce,
} from "./vector-stats.js";
import { restoreContext } from "../memory/restore.js";
import type { ObservationType } from "../memory/types.js";
import { knowledgeClient, knowledgeFor } from "./knowledge-context.js";
import { storeVisibility } from "../knowledge/client/backend-team.js";

const visibilityOf = (v: unknown): "team" | "private" | undefined =>
  v === "team" || v === "private" ? v : undefined;
const authorOf = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() !== "" ? v.trim().slice(0, 500) : undefined;

/** Ids of the `#<id> [type]` lines a restore rendered (usage, Phase 10). */
export function renderedIds(markdown: string): number[] {
  const ids: number[] = [];
  for (const m of markdown.matchAll(/^#(\d+) \[/gm)) ids.push(Number(m[1]));
  return ids;
}

/** Handle the memory routes. Returns null for any other request. */
export async function handleMemoryRoute(
  url: URL,
  req: Request,
  ctx: SidecarContext,
): Promise<Response | null> {
  const path = url.pathname;
  const method = req.method;

  if (path === "/observation" && method === "POST") {
    return handleAddObservation(req, ctx);
  }
  if (path === "/context" && method === "GET") {
    return handleRestoreContext(url, ctx);
  }
  if (path === "/memory/search" && method === "POST") {
    return handleMemorySearch(req, ctx);
  }
  if (path === "/memory/timeline" && method === "POST") {
    return handleMemoryTimeline(req, ctx);
  }
  if (path === "/memory/get" && method === "POST") {
    return handleMemoryGet(req, ctx);
  }
  if (path === "/memory/update" && method === "POST") {
    return handleMemoryUpdate(req, ctx);
  }
  if (path === "/memory/delete" && method === "POST") {
    return handleMemoryDelete(req, ctx);
  }
  if (path === "/memory/share" && method === "POST") {
    const body = await readBody<{ id: number; shared?: boolean }>(req);
    const client = knowledgeClient(ctx);
    if (!client?.owns(body.id)) return ok({ status: "local" });
    return ok(await client.share(body.id, { shared: body.shared !== false }));
  }
  if (path === "/memory/stats" && method === "GET") {
    return handleMemoryStats(ctx);
  }
  return null;
}

async function handleAddObservation(
  req: Request,
  ctx: SidecarContext,
): Promise<Response> {
  const body = await readBody<{
    sessionId: string;
    projectPath: string;
    type: string;
    title: string;
    content: string;
    filePaths?: string[];
    tags?: string[];
    metadata?: Record<string, unknown>;
    /** Phase 6 (D11): explicit visibility; stored locally for local rows. */
    visibility?: string;
    /** Phase 6: the server's curated flag (shareable types only). */
    shared?: boolean;
  }>(req);

  const projectPath = normalizeProjectKey(body.projectPath);
  if (!projectPath) return fail(MISSING_PROJECT_PATH);

  const input = {
    sessionId: body.sessionId,
    projectPath,
    timestamp: Date.now(),
    type: body.type as ObservationType,
    title: body.title,
    content: body.content,
    filePaths: body.filePaths ?? [],
    tags: body.tags ?? [],
    metadata: body.metadata ?? {},
  };
  // D3/D10: ALWAYS the deduped path — the service decides eligibility (a
  // client error signature, an auto-capture source, or a dedupeKey), so every
  // client version's auto-captures collapse server-side. Eligible
  // observations gain `deduplicated` in the response; others are unchanged.
  // A project routed to a knowledge server is written there too (Phase 5).
  const visibility = visibilityOf(body.visibility);
  const route = await knowledgeFor(ctx, projectPath);
  const r = route
    ? await knowledgeClient(ctx)!.addObservation(route, input, {
        visibility,
        shared: body.shared === true,
      })
    : ctx.service.addObservationDeduped(input);
  // Deviation 5: kept on a local row too, so a later `push` honours it.
  if (!route && visibility && !r.deduplicated) {
    storeVisibility(ctx.store.getRawDb(), r.observation.id, visibility);
  }
  return ok(
    r.deduplicable
      ? { ...r.observation, deduplicated: r.deduplicated }
      : r.observation,
  );
}

async function handleRestoreContext(
  url: URL,
  ctx: SidecarContext,
): Promise<Response> {
  // D3: the KEY is canonical. D8: shared memory is read from the WORKSPACE —
  // an explicit `workspace` param, else the local checkout of the raw
  // `project` (an old CC hook sends its raw cwd; the plugin sends identity,
  // whose workspace is the main checkout, i.e. unchanged behaviour).
  const rawProject = url.searchParams.get("project");
  const projectPath = normalizeProjectFilter(rawProject);
  if (!projectPath || !rawProject) {
    return fail("Missing 'project' query param");
  }
  const rawWorkspace = url.searchParams.get("workspace")?.trim();
  const workspacePath = rawWorkspace
    ? resolve(rawWorkspace)
    : resolveWorkspaceRoot(rawProject.trim());

  const semanticQuery = url.searchParams.get("semanticQuery") ?? undefined;
  const route = await knowledgeFor(ctx, projectPath, workspacePath);
  if (route) {
    const r = await knowledgeClient(ctx)!.context(route, {
      workspace: workspacePath,
      semanticQuery,
    });
    return ok({ hasMemory: r.hasMemory, markdown: r.markdown });
  }
  const result = await restoreContext(ctx.service, {
    projectPath,
    workspacePath,
    semanticQuery,
  });
  // Rendered into a session's context = used (Phase 10 carry-over).
  ctx.service.recordUse(renderedIds(result.markdown));
  return ok({ hasMemory: result.hasMemory, markdown: result.markdown });
}

async function handleMemorySearch(
  req: Request,
  ctx: SidecarContext,
): Promise<Response> {
  const body = await readBody<{
    query: string;
    project?: string;
    type?: string;
    limit?: number;
    recordUse?: boolean;
    author?: string;
  }>(req);
  // D3 — reads fail open: blank/absent = all projects; supplied = canonical.
  const project = normalizeProjectFilter(body.project);
  const type = body.type as ObservationType | undefined;
  const limit = body.limit ?? 20;
  const route = project ? await knowledgeFor(ctx, project) : null;
  if (route) {
    return ok(
      await knowledgeClient(ctx)!.search(route, body.query, {
        type,
        limit,
        author: authorOf(body.author),
        recordUse: body.recordUse === true,
      }),
    );
  }
  const results = await ctx.service.search(body.query, {
    project,
    type,
    limit,
  });
  // Usage only when the caller says the hits are shown to the model
  // (`recordUse: true` — pre-edit-guide, instructions-loaded, the OpenCode
  // engine). Use otherwise = memory_get.
  if (body.recordUse === true) ctx.service.recordUse(results.map((x) => x.id));
  return ok(results);
}

async function handleMemoryTimeline(
  req: Request,
  ctx: SidecarContext,
): Promise<Response> {
  const body = await readBody<{
    anchor: number;
    depth?: number;
    project?: string;
    author?: string;
  }>(req);
  const d = body.depth ?? 5;
  const author = authorOf(body.author);
  const remote = await knowledgeClient(ctx)?.timeline(
    body.anchor,
    d,
    author ? { author } : undefined,
  );
  if (remote) return ok(remote);
  const project = normalizeProjectFilter(body.project);
  const result = ctx.service.timeline(body.anchor, d, d, project);
  return ok(result);
}

async function handleMemoryGet(
  req: Request,
  ctx: SidecarContext,
): Promise<Response> {
  const body = await readBody<{ ids: number[] }>(req);
  const client = knowledgeClient(ctx);
  if (client && body.ids.some((id) => client.owns(id))) {
    // Handles: the server records their use; local ids are recorded here.
    const all = await client.get(body.ids);
    ctx.service.recordUse(
      all.filter((o) => !client.owns(o.id)).map((o) => o.id),
    );
    return ok(all);
  }
  const observations = ctx.service.getObservations(body.ids);
  ctx.service.recordUse(observations.map((o) => o.id));
  return ok(observations);
}

async function handleMemoryUpdate(
  req: Request,
  ctx: SidecarContext,
): Promise<Response> {
  const body = await readBody<{
    id: number;
    title?: string;
    content?: string;
    type?: string;
    tags?: string[];
    filePaths?: string[];
  }>(req);
  const client = knowledgeClient(ctx);
  if (client?.owns(body.id)) {
    return ok(
      await client.update(body.id, {
        title: body.title,
        content: body.content,
        type: body.type as ObservationType | undefined,
        tags: body.tags,
        filePaths: body.filePaths,
      }),
    );
  }
  // Goes through the SERVICE so the vector embedding is re-indexed too.
  const updated = ctx.service.updateObservation(body.id, {
    title: body.title,
    content: body.content,
    type: body.type as ObservationType | undefined,
    tags: body.tags,
    filePaths: body.filePaths,
  });
  return ok(updated);
}

async function handleMemoryDelete(
  req: Request,
  ctx: SidecarContext,
): Promise<Response> {
  const body = await readBody<{ id: number }>(req);
  const client = knowledgeClient(ctx);
  if (client?.owns(body.id))
    return ok({ deleted: await client.delete(body.id) });
  // SERVICE delete removes the vector embedding, not just the FTS row.
  const deleted = ctx.service.deleteObservation(body.id);
  return ok({ deleted });
}

function handleMemoryStats(ctx: SidecarContext): Response {
  const stats = ctx.service.getStats();
  if (ctx.vectorState) {
    stats.vector = buildVectorStats(ctx.vectorState);
    if (ctx.vectorState.status === "unavailable") {
      // Lazy one-time alert — avoids touching server.ts's init path
      notifyVectorUnavailableOnce(ctx.store, ctx.vectorState.error);
    }
  }
  return ok(stats);
}
