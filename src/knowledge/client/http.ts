/**
 * Typed `/v1` client for one knowledge-server route (Phase 5, D10): the
 * endpoints over `RouteTransport` (timeouts, retry with jitter, route health,
 * redaction — see `http-transport.ts`), the lazy `/v1/meta` compatibility
 * check (`protocol === 1`, memoized once it succeeds or proves
 * incompatible), and one instance per route (`httpFor`).
 */
import { z } from "zod";
import {
  ContextResponseSchema,
  LocateResponseSchema,
  MetaResponseSchema,
  ObservationIndexSchema,
  ObservationSchema,
  ObservationWriteResponseSchema,
  PROTOCOL_VERSION,
  SearchResponseSchema,
  StatsResponseSchema,
  type ContextResponse,
  type LocateResponse,
  type MetaResponse,
  type Observation,
  type ObservationIndex,
  type ObservationCreate,
  type ObservationPatch,
  type ObservationWriteResponse,
  type SearchResponse,
  type SessionContextRequest,
} from "../protocol/index.js";
import { SyncEndpoints } from "./http-sync.js";
import {
  KnowledgeHttpError,
  type CallOptions,
  type HttpDeps,
  type RouteRef,
} from "./http-transport.js";

export {
  KnowledgeHttpError,
  type CallOptions,
  type FetchFn,
  type HttpDeps,
  type RouteRef,
} from "./http-transport.js";

const LooseMeta = MetaResponseSchema.extend({ protocol: z.number() });

const ObservationsResponse = z.object({
  observations: z.array(ObservationSchema),
});

/** `/timeline` answers trimmed index rows, like search. */
const IndexRowsResponse = z.object({
  observations: z.array(ObservationIndexSchema),
});

export type SessionContextResult =
  { status: 200; body: ContextResponse; etag: string | null } | { status: 304 };

export class KnowledgeHttp extends SyncEndpoints {
  private compatible: Promise<MetaResponse> | null = null;

  // ─── Endpoints ──────────────────────────────────────────────────────────

  meta(o: CallOptions = {}): Promise<MetaResponse> {
    // Parsed loosely: a newer protocol must surface as INCOMPATIBLE, not as
    // an unparseable response.
    return this.call("GET", "/v1/meta", undefined, LooseMeta, {
      ...o,
      skipCompat: true,
    }) as Promise<MetaResponse>;
  }

  /** Memoized `/v1/meta` check; throws `INCOMPATIBLE` for another protocol. */
  ensureCompatible(o: CallOptions = {}): Promise<MetaResponse> {
    if (!this.compatible) {
      this.compatible = this.meta(o).then((m) => {
        if (m.protocol !== PROTOCOL_VERSION) {
          throw new KnowledgeHttpError(
            "INCOMPATIBLE",
            0,
            `${this.route.name}: server speaks protocol ${String(m.protocol)}, client ${PROTOCOL_VERSION}`,
          );
        }
        return m;
      });
      // A transient failure must not memoize; incompatibility must.
      this.compatible.catch((e: unknown) => {
        if (!(e instanceof KnowledgeHttpError && e.code === "INCOMPATIBLE")) {
          this.compatible = null;
        }
      });
    }
    return this.compatible;
  }

  locate(projectIds: string[], o?: CallOptions): Promise<LocateResponse> {
    return this.call(
      "POST",
      "/v1/locate",
      { projectIds },
      LocateResponseSchema,
      o,
    );
  }

  createObservation(
    pid: string,
    body: ObservationCreate,
    o?: CallOptions,
  ): Promise<ObservationWriteResponse> {
    return this.call(
      "POST",
      `${p(pid)}/observations`,
      body,
      ObservationWriteResponseSchema,
      o,
    );
  }

  async getObservations(
    pid: string,
    ids: number[],
    o?: CallOptions,
  ): Promise<Observation[]> {
    if (ids.length === 0) return [];
    const r = await this.call(
      "GET",
      `${p(pid)}/observations?ids=${ids.join(",")}`,
      undefined,
      ObservationsResponse,
      { ...o, read: true },
    );
    return r.observations;
  }

  async patchObservation(
    pid: string,
    id: number,
    patch: ObservationPatch,
    o?: CallOptions,
  ): Promise<void> {
    await this.call("PATCH", `${p(pid)}/observations/${id}`, patch, null, o);
  }

  async deleteObservation(
    pid: string,
    id: number,
    o?: CallOptions,
  ): Promise<void> {
    await this.call(
      "DELETE",
      `${p(pid)}/observations/${id}`,
      undefined,
      null,
      o,
    );
  }

  search(
    pid: string,
    req: {
      query: string;
      limit?: number;
      types?: string[];
      files?: string[];
      author?: string;
    },
    o?: CallOptions,
  ): Promise<SearchResponse> {
    return this.call("POST", `${p(pid)}/search`, req, SearchResponseSchema, {
      ...o,
      read: true,
    });
  }

  async sessionContext(
    pid: string,
    req: Partial<SessionContextRequest>,
    etag?: string | null,
    o?: CallOptions,
  ): Promise<SessionContextResult> {
    const res = await this.raw(
      "POST",
      `${p(pid)}/session-context`,
      req,
      { ...o, read: true },
      etag ? { "if-none-match": etag } : undefined,
    );
    if (res.status === 304) return { status: 304 };
    const body = await this.parse(res, ContextResponseSchema);
    return { status: 200, body, etag: res.headers.get("etag") };
  }

  async timeline(
    pid: string,
    q: { anchor?: number; before?: number; after?: number; author?: string },
    o?: CallOptions,
  ): Promise<ObservationIndex[]> {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(q)) {
      if (v !== undefined) qs.set(k, String(v));
    }
    const r = await this.call(
      "GET",
      `${p(pid)}/timeline?${qs}`,
      undefined,
      IndexRowsResponse,
      { ...o, read: true },
    );
    return r.observations;
  }

  stats(pid: string, o?: CallOptions) {
    return this.call("GET", `${p(pid)}/stats`, undefined, StatsResponseSchema, {
      ...o,
      read: true,
    });
  }
}

const p = (pid: string) => `/v1/projects/${encodeURIComponent(pid)}`;

const registry = new Map<string, KnowledgeHttp>();

/** One client per route (server name + url). */
export function httpFor(
  route: RouteRef,
  bearer: () => string | null,
  deps?: HttpDeps,
): KnowledgeHttp {
  const key = `${route.name}\n${route.url}`;
  let h = registry.get(key);
  if (!h) {
    h = new KnowledgeHttp(route, bearer, deps);
    registry.set(key, h);
  }
  return h;
}

/** Tests only. */
export function clearHttpRegistry(): void {
  registry.clear();
}
