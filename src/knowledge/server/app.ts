/**
 * The knowledge server's HTTP app (`Bun.serve`'s `fetch`). Every `/v1`
 * route authenticates first; project routes then resolve the namespace from
 * the assignment and authorize (`project-access.ts`). Errors become a
 * stack-free 500; logs never carry credentials.
 */
import type { AuthContext, AuthResult, Principal } from "../auth/index.js";
import { isAuthFailure, unauthorizedResponse } from "../auth/index.js";
import type { Embedder } from "../../retrieval/index.js";
import { errorResponse, invalid, maybeGzip } from "./http.js";
import { errorText } from "./redact.js";
import { MIN_LSN_HEADER } from "../protocol/server-team.js";
import { createResultCache } from "./cache.js";
import {
  DEFAULT_LSN_WAIT_MS,
  parseLsn,
  waitForLsn,
  type WalAccess,
} from "./lsn.js";
import {
  createServerMetrics,
  routeTemplate,
  type ServerMetrics,
} from "./metrics.js";
import { createRateLimits, type RateLimits } from "./rate-limit.js";
import { adminMaintenanceRoutes } from "./routes/admin-maintenance.js";
import { adminNamespaceRoutes } from "./routes/admin-namespaces.js";
import { namespaceListRoutes } from "./routes/namespaces.js";
import { contextRoutes } from "./routes/context.js";
import { createLocateLimiter, metaRoutes } from "./routes/meta.js";
import { notificationRoutes } from "./routes/notifications.js";
import { observationRoutes } from "./routes/observations.js";
import { specRoutes } from "./routes/specs.js";
import { teamRoutes } from "./routes/team.js";
import type { SearchCache } from "./search/cached.js";
import type { ServerStorage } from "./storage/server-types.js";
import {
  DEFAULT_WRITE_TIMEOUT_MS,
  isBoundedWrite,
  withWriteTimeout,
} from "./write-timeout.js";

export interface AppConfig {
  serverVersion: string;
  /** Size-routing threshold (part of the session-context ETag). */
  exactMaxRows: number;
  /** Locate calls per minute per principal. */
  locateRatePerMin: number;
  model: { id: string; dim: number; dtype: string; modelKey: string };
  /** Result-cache entries per replica (0 disables). Default 2,000. */
  cacheMax?: number;
  /** Result-cache TTL. Default 60 s. */
  cacheTtlMs?: number;
  /** Requests per minute per (tenant, subject); 0 = off. Default 600. */
  ratePerMin?: number;
  /** Failed authentications per minute per address; 0 = off. Default 60. */
  authFailPerMin?: number;
  /** How long a standby read waits for `x-sentinal-min-lsn`. Default 1 s. */
  lsnWaitMs?: number;
  /** Bound on `POST /observations` (503 `WRITE_TIMEOUT`). Default 30 s. */
  writeTimeoutMs?: number;
  /** `/metrics` access: loopback peers only (default), anyone, or nobody. */
  metricsMode?: MetricsMode;
}

export type MetricsMode = "loopback" | "public" | "off";

export type { WalAccess } from "./lsn.js";

export type AppLog = (
  level: "info" | "warn" | "error",
  message: string,
  fields?: Record<string, unknown>,
) => void;

export interface Readiness {
  ok: boolean;
  checks: Record<string, unknown>;
}

export interface AppDeps {
  storage: ServerStorage;
  /** The embedder once warm, else null (search is then FTS-only). */
  embedder: () => Embedder | null;
  authenticate: (req: Request, ctx?: AuthContext) => Promise<AuthResult>;
  readiness: () => Promise<Readiness>;
  /** Shared registry (serve.ts also feeds it from the queue and auth). */
  metrics?: ServerMetrics;
  /** WAL positions (absent for the in-memory storage: no `lsn`, no gate). */
  wal?: WalAccess;
  /** The local embed queue (absent on `--role api`). */
  queue?: { wake(): void };
  config: AppConfig;
  now?: () => number;
  log?: AppLog;
}

export interface AppState {
  locate: ReturnType<typeof createLocateLimiter>;
  /** Per-replica search result cache (consulted only after authorization). */
  results: SearchCache;
  limits: RateLimits;
  metrics: ServerMetrics;
}

export interface RouteCtx {
  req: Request;
  url: URL;
  deps: AppDeps;
  state: AppState;
  params: Record<string, string>;
  /** Set for every non-public route. */
  principal: Principal;
  /** The peer address, when the listener reports one. */
  remoteAddress?: string;
  now: number;
}

export interface Route {
  method: string;
  path: RegExp;
  /** No authentication (`/healthz`, `/readyz`). */
  public?: boolean;
  handle(ctx: RouteCtx): Promise<Response>;
}

export interface App {
  fetch(
    req: Request,
    server?: { requestIP(req: Request): { address: string } | null },
  ): Promise<Response>;
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD"]);

function rateLimited(seconds: number): Response {
  return errorResponse(
    "RATE_LIMITED",
    429,
    {},
    { "retry-after": String(seconds) },
  );
}

/** Read-your-writes: wait for `x-sentinal-min-lsn` on a standby (≤ lsnWaitMs). */
async function lsnGate(req: Request, deps: AppDeps): Promise<Response | null> {
  const min = req.headers.get(MIN_LSN_HEADER);
  if (min === null) return null;
  if (parseLsn(min) === null) return invalid(`${MIN_LSN_HEADER} must be X/Y`);
  if (!deps.wal) return null;
  const ok = await waitForLsn(deps.wal, min, {
    timeoutMs: deps.config.lsnWaitMs ?? DEFAULT_LSN_WAIT_MS,
  });
  return ok ? null : errorResponse("NOT_CAUGHT_UP", 503);
}

export function createApp(deps: AppDeps): App {
  const routes: Route[] = [
    ...metaRoutes,
    ...observationRoutes,
    ...contextRoutes,
    ...adminNamespaceRoutes,
    ...namespaceListRoutes,
    ...specRoutes,
    ...notificationRoutes,
    ...teamRoutes,
    ...adminMaintenanceRoutes,
  ];
  const state: AppState = {
    locate: createLocateLimiter(deps.config.locateRatePerMin),
    results: createResultCache({
      max: deps.config.cacheMax,
      ttlMs: deps.config.cacheTtlMs,
      now: deps.now,
    }),
    limits: createRateLimits({
      ratePerMin: deps.config.ratePerMin ?? 600,
      authFailPerMin: deps.config.authFailPerMin ?? 60,
    }),
    metrics: deps.metrics ?? createServerMetrics(),
  };
  const templates = new Map(routes.map((r) => [r, routeTemplate(r.path)]));
  const log = deps.log ?? (() => {});

  async function dispatch(
    req: Request,
    remoteAddress: string | undefined,
    url: URL,
    route: { label: string },
  ): Promise<Response> {
    const matching = routes
      .map((r) => ({ r, m: r.path.exec(url.pathname) }))
      .filter((x) => x.m);
    if (matching.length === 0) return errorResponse("NOT_FOUND", 404);
    route.label = templates.get(matching[0]!.r)!;
    const hit = matching.find((x) => x.r.method === req.method);
    if (!hit) {
      return errorResponse("NOT_FOUND", 405, {
        detail: `method ${req.method} not allowed`,
      });
    }
    route.label = templates.get(hit.r)!;
    const params = { ...(hit.m!.groups ?? {}) };
    const now = (deps.now ?? Date.now)();
    const base = { req, url, deps, state, params, now, remoteAddress };
    if (hit.r.public) {
      return hit.r.handle({
        ...base,
        principal: undefined as unknown as Principal,
      });
    }
    const addr = remoteAddress ?? "";
    const blocked = state.limits.authBlocked(addr, now);
    if (blocked > 0) return rateLimited(blocked);
    const who = await deps.authenticate(req, { remoteAddress });
    if (isAuthFailure(who)) {
      state.limits.authFailed(addr, now);
      return unauthorizedResponse(who);
    }
    const wait = state.limits.principal(who.tenantId, who.subject, now);
    if (wait > 0) return rateLimited(wait);
    const gate = await lsnGate(req, deps);
    if (gate) return gate;
    const handle = () => hit.r.handle({ ...base, principal: who });
    if (!isBoundedWrite(req.method, route.label)) return handle();
    const ms = deps.config.writeTimeoutMs ?? DEFAULT_WRITE_TIMEOUT_MS;
    return withWriteTimeout(ms, handle);
  }

  return {
    async fetch(req, server) {
      const t0 = performance.now();
      const url = new URL(req.url);
      const route = { label: "unmatched" };
      let res: Response;
      try {
        res = await dispatch(req, server?.requestIP(req)?.address, url, route);
      } catch (e) {
        log("error", "request failed", {
          method: req.method,
          path: new URL(req.url).pathname,
          error: errorText(e),
        });
        res = errorResponse("INTERNAL", 500);
      }
      const out = await maybeGzip(req, res);
      const ms = performance.now() - t0;
      const method = METHODS.has(req.method) ? req.method : "OTHER";
      state.metrics.httpRequests.inc({
        route: route.label,
        method,
        status: String(out.status),
      });
      state.metrics.httpSeconds.observe(
        { route: route.label, method },
        ms / 1000,
      );
      log("info", "request", {
        method: req.method,
        route: route.label,
        status: out.status,
        ms: Math.round(ms),
      });
      return out;
    },
  };
}
