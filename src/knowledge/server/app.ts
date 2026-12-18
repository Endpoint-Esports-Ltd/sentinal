/**
 * The knowledge server's HTTP app (`Bun.serve`'s `fetch`). Every `/v1`
 * route authenticates first; project routes then resolve the namespace from
 * the assignment and authorize (`project-access.ts`). Errors become a
 * stack-free 500; logs never carry credentials.
 */
import type { AuthContext, AuthResult, Principal } from "../auth/index.js";
import { isAuthFailure, unauthorizedResponse } from "../auth/index.js";
import type { Embedder } from "../../retrieval/index.js";
import { errorResponse, maybeGzip } from "./http.js";
import { errorText } from "./redact.js";
import { contextRoutes } from "./routes/context.js";
import { createLocateLimiter, metaRoutes } from "./routes/meta.js";
import { observationRoutes } from "./routes/observations.js";
import type { KnowledgeStorage } from "./storage/types.js";

export interface AppConfig {
  serverVersion: string;
  /** Size-routing threshold (part of the session-context ETag). */
  exactMaxRows: number;
  /** Locate calls per minute per principal. */
  locateRatePerMin: number;
  model: { id: string; dim: number; dtype: string; modelKey: string };
}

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
  storage: KnowledgeStorage;
  /** The embedder once warm, else null (search is then FTS-only). */
  embedder: () => Embedder | null;
  authenticate: (req: Request, ctx?: AuthContext) => Promise<AuthResult>;
  readiness: () => Promise<Readiness>;
  /** The local embed queue (absent on `--role api`). */
  queue?: { wake(): void };
  config: AppConfig;
  now?: () => number;
  log?: AppLog;
}

export interface AppState {
  locate: ReturnType<typeof createLocateLimiter>;
}

export interface RouteCtx {
  req: Request;
  url: URL;
  deps: AppDeps;
  state: AppState;
  params: Record<string, string>;
  /** Set for every non-public route. */
  principal: Principal;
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

export function createApp(deps: AppDeps): App {
  const routes: Route[] = [
    ...metaRoutes,
    ...observationRoutes,
    ...contextRoutes,
  ];
  const state: AppState = {
    locate: createLocateLimiter(deps.config.locateRatePerMin),
  };
  const log = deps.log ?? (() => {});

  async function dispatch(
    req: Request,
    remoteAddress: string | undefined,
  ): Promise<Response> {
    const url = new URL(req.url);
    const matching = routes
      .map((r) => ({ r, m: r.path.exec(url.pathname) }))
      .filter((x) => x.m);
    if (matching.length === 0) return errorResponse("NOT_FOUND", 404);
    const hit = matching.find((x) => x.r.method === req.method);
    if (!hit) {
      return errorResponse("NOT_FOUND", 405, {
        detail: `method ${req.method} not allowed`,
      });
    }
    const params = { ...(hit.m!.groups ?? {}) };
    const now = (deps.now ?? Date.now)();
    if (hit.r.public) {
      return hit.r.handle({
        req,
        url,
        deps,
        state,
        params,
        now,
        principal: undefined as unknown as Principal,
      });
    }
    const who = await deps.authenticate(req, { remoteAddress });
    if (isAuthFailure(who)) return unauthorizedResponse(who);
    return hit.r.handle({ req, url, deps, state, params, now, principal: who });
  }

  return {
    async fetch(req, server) {
      const t0 = performance.now();
      let res: Response;
      try {
        res = await dispatch(req, server?.requestIP(req)?.address);
      } catch (e) {
        log("error", "request failed", {
          method: req.method,
          path: new URL(req.url).pathname,
          error: errorText(e),
        });
        res = errorResponse("INTERNAL", 500);
      }
      const out = await maybeGzip(req, res);
      log("info", "request", {
        method: req.method,
        path: new URL(req.url).pathname,
        status: out.status,
        ms: Math.round(performance.now() - t0),
      });
      return out;
    },
  };
}
