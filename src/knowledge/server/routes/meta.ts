/**
 * Health, readiness, meta, locate (D10 discovery) and project assignment.
 *
 * Locate answers `{unknown: true}` identically for unknown, forbidden and
 * malformed ids, and is rate-limited per `tenant|subject` with a token
 * bucket (per replica — limiting is not correctness state).
 */
import { PROJECT_ID_RE, can, notFoundResponse } from "../../auth/index.js";
import {
  AssignmentRequestSchema,
  LocateRequestSchema,
  PROTOCOL_VERSION,
} from "../../protocol/index.js";
import type { Route } from "../app.js";
import { errorResponse, json, parseBody } from "../http.js";
import { ensureTenantOnce, scopeOf } from "../project-access.js";

export const CAPABILITIES = [
  "observations",
  "search",
  "search-batch",
  "context",
  "session-context",
  "timeline",
  "stats",
  "locate",
  "assignment",
] as const;

export const DEFAULT_LOCATE_RATE = 60;
const MAX_BUCKETS = 10_000;

/** Token bucket: `perMinute` calls, refilled continuously. */
export function createLocateLimiter(perMinute: number) {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const rate = perMinute / 60_000;
  return {
    /** 0 when allowed, else the seconds to wait. */
    take(key: string, now: number): number {
      let b = buckets.get(key);
      if (!b) {
        if (buckets.size >= MAX_BUCKETS) buckets.clear();
        b = { tokens: perMinute, at: now };
        buckets.set(key, b);
      }
      b.tokens = Math.min(perMinute, b.tokens + (now - b.at) * rate);
      b.at = now;
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return 0;
      }
      return Math.max(1, Math.ceil((1 - b.tokens) / rate / 1000));
    },
  };
}

export const metaRoutes: Route[] = [
  {
    method: "GET",
    path: /^\/healthz$/,
    public: true,
    async handle() {
      return json({ status: "ok" });
    },
  },
  {
    method: "GET",
    path: /^\/readyz$/,
    public: true,
    async handle(ctx) {
      const r = await ctx.deps.readiness();
      return json(r, r.ok ? 200 : 503);
    },
  },
  {
    method: "GET",
    path: /^\/v1\/meta$/,
    async handle(ctx) {
      return json({
        serverVersion: ctx.deps.config.serverVersion,
        protocol: PROTOCOL_VERSION,
        embeddingModel: ctx.deps.config.model,
        capabilities: CAPABILITIES,
      });
    },
  },
  {
    method: "POST",
    path: /^\/v1\/locate$/,
    async handle(ctx) {
      const p = ctx.principal;
      const wait = ctx.state.locate.take(`${p.tenantId}|${p.subject}`, ctx.now);
      if (wait > 0) {
        return errorResponse(
          "RATE_LIMITED",
          429,
          {},
          {
            "retry-after": String(wait),
          },
        );
      }
      const body = await parseBody(ctx.req, LocateRequestSchema);
      if (!body.ok) return body.res;
      const ids = body.value.projectIds;
      const valid = ids.filter((id) => PROJECT_ID_RE.test(id));
      const assigned = await ctx.deps.storage.getAssignments(scopeOf(p), [
        ...new Set(valid),
      ]);
      const results: Record<string, { namespace: string } | { unknown: true }> =
        {};
      for (const id of ids) {
        const ns = assigned.get(id);
        results[id] =
          ns && can(p, "read", ns, id) ? { namespace: ns } : { unknown: true };
      }
      return json({ results });
    },
  },
  {
    method: "PUT",
    path: /^\/v1\/projects\/(?<pid>[^/]+)\/assignment$/,
    async handle(ctx) {
      const pid = ctx.params.pid!;
      if (!PROJECT_ID_RE.test(pid)) return notFoundResponse();
      const body = await parseBody(ctx.req, AssignmentRequestSchema);
      if (!body.ok) return body.res;
      const { namespace: target, displayName } = body.value;
      const p = ctx.principal;
      const { storage } = ctx.deps;
      const scope = scopeOf(p);
      const settled = (current: string) => {
        if (!can(p, "read", current, pid)) return notFoundResponse();
        if (current === target) {
          return json({ namespace: current, status: "unchanged" });
        }
        return errorResponse("PROJECT_ALREADY_ASSIGNED", 409);
      };
      const current = await storage.getAssignment(scope, pid);
      if (current) return settled(current);
      if (!can(p, "write", target, pid)) {
        // Writable in the namespace but not for this project id: no discovery.
        if (can(p, "write", target)) return notFoundResponse();
        return errorResponse("FORBIDDEN", 403);
      }
      await ensureTenantOnce(storage, scope);
      if (!(await storage.listNamespaces(scope)).includes(target)) {
        // The caller may write `target` (e.g. a wildcard grant): naming it leaks nothing.
        return errorResponse("NAMESPACE_NOT_FOUND", 404);
      }
      const r = await storage.assign(scope, pid, target, displayName);
      if (r.status === "already") return settled(r.namespace);
      return json({ namespace: target, status: "assigned" }, 201);
    },
  },
];
