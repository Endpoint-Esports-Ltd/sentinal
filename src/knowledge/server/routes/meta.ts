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
import {
  canonicalId,
  ensureTenantOnce,
  ruleVerdict,
  scopeOf,
  unassignedConflict,
} from "../project-access.js";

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
  "admin-namespaces",
  "aliases",
  "specs",
  "notifications",
  "usage",
  "namespaces",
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

/** Loopback peers, incl. IPv4-mapped IPv6 (`::ffff:127.x.y.z`). */
export function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.replace(/^::ffff:/i, "");
  return address === "::1" || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(v4);
}

export const metaRoutes: Route[] = [
  {
    method: "GET",
    path: /^\/metrics$/,
    public: true,
    async handle(ctx) {
      const mode = ctx.deps.config.metricsMode ?? "loopback";
      if (
        mode === "off" ||
        (mode === "loopback" && !isLoopback(ctx.remoteAddress))
      ) {
        return errorResponse("NOT_FOUND", 404);
      }
      return new Response(ctx.state.metrics.registry.render(), {
        headers: { "content-type": "text/plain; version=0.0.4; charset=utf-8" },
      });
    },
  },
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
      const valid = [...new Set(ids.filter((id) => PROJECT_ID_RE.test(id)))];
      const { storage } = ctx.deps;
      const aliases = await storage.resolveAliases(scopeOf(p), valid);
      const canon = (id: string) => aliases.get(id) ?? id;
      const assigned = await storage.getAssignments(scopeOf(p), [
        ...new Set(valid.map(canon)),
      ]);
      const results: Record<string, { namespace: string } | { unknown: true }> =
        {};
      for (const id of ids) {
        const c = canon(id);
        const ns = assigned.get(c);
        results[id] =
          ns && can(p, "read", ns, c) ? { namespace: ns } : { unknown: true };
      }
      return json({ results });
    },
  },
  {
    method: "PUT",
    path: /^\/v1\/projects\/(?<pid>[^/]+)\/assignment$/,
    async handle(ctx) {
      const requested = ctx.params.pid!;
      if (!PROJECT_ID_RE.test(requested)) return notFoundResponse();
      const body = await parseBody(ctx.req, AssignmentRequestSchema);
      if (!body.ok) return body.res;
      const { namespace: target, displayName } = body.value;
      const p = ctx.principal;
      const { storage } = ctx.deps;
      const scope = scopeOf(p);
      const pid = await canonicalId(storage, scope, requested);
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
      const rule = await ruleVerdict(storage, p, pid, displayName);
      if (rule.kind === "blocked") return notFoundResponse();
      if (rule.kind === "conflict" && !rule.writable.includes(target)) {
        return unassignedConflict(rule.writable);
      }
      if (rule.kind === "assign" && rule.namespace !== target) {
        return unassignedConflict([rule.namespace]);
      }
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
