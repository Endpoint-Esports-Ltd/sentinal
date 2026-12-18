/**
 * Knowledge client (Phase 5 of the distributed knowledge server plan): the
 * sidecar's remote backend for projects routed to a knowledge server.
 *
 * `createKnowledgeClient` reads the user's configuration; with no server
 * configured (or `SENTINAL_KNOWLEDGE_MODE=local`) it returns a disabled
 * client that does no I/O at all, so local mode stays byte-identical.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { join } from "node:path";
import type { MemoryStore } from "../../memory/store.js";
import type { MemoryService } from "../../memory/service.js";
import type {
  CreateObservation,
  ObservationType,
  TimelineResult,
} from "../../memory/types.js";
import {
  portableProjectId,
  type PortableProjectId,
} from "../../project/portable-id.js";
import type { StatsResponse } from "../protocol/index.js";
import { AssociationCache } from "./associations.js";
import {
  deleteObservation,
  getObservations,
  updateObservation,
} from "./backend-rows.js";
import {
  addObservation,
  payloadContext,
  recordCreated,
  type Core,
  type RouteCtx,
  type RoutedObservation,
  type ServerHandle,
  type WriteResult,
} from "./backend.js";
import {
  contextRemote,
  searchRemote,
  statsRemote,
  timelineRemote,
  type ContextInput,
  type RoutedSearchResult,
} from "./backend-read.js";
import { ReadCache } from "./cache.js";
import {
  configHome,
  loadClientConfig,
  type ClientConfig,
  type Env,
  type FileReader,
} from "./config.js";
import { drainOutbox, flushAll, type DrainDeps } from "./drain.js";
import { HandleStore, isHandle } from "./handles.js";
import { KnowledgeHttp, type FetchFn } from "./http.js";
import { openOutbox } from "./outbox.js";
import { toCreatePayload, type LocalPatch } from "./payload.js";
import { createResolver, type Notice } from "./resolve.js";
import { bearerFor, principalScope } from "./token.js";

export type {
  RouteCtx,
  RoutedObservation,
  RoutedSearchResult,
  WriteResult,
  Notice,
};

export interface KnowledgeClientDeps {
  store: MemoryStore;
  service: MemoryService;
  env: Env;
  fetch?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
  notify?: (n: Notice) => void;
  /** Canonical key of the project the process was launched in. */
  launchProject?: string | null;
  homedir?: () => string;
  readFile?: FileReader;
  portableId?: (projectKey: string, env: Env) => PortableProjectId;
}

export interface KnowledgeClient {
  enabled: boolean;
  /** A server is configured: no local vector model at boot (lazy for local projects). */
  thin: boolean;
  config: ClientConfig;
  routeFor(projectKey: string, workspace?: string): Promise<RouteCtx | null>;
  /** True for ids the client answers for (handles). */
  owns(id: number): boolean;
  addObservation(r: RouteCtx, input: CreateObservation): Promise<WriteResult>;
  search(
    r: RouteCtx,
    query: string,
    opts?: { type?: ObservationType; limit?: number },
  ): Promise<RoutedSearchResult[]>;
  context(
    r: RouteCtx,
    input: ContextInput,
  ): Promise<{ markdown: string; hasMemory: boolean }>;
  timeline(anchor: number, depth: number): Promise<TimelineResult | null>;
  stats(r: RouteCtx): Promise<StatsResponse | null>;
  get(ids: readonly number[]): Promise<RoutedObservation[]>;
  update(
    id: number,
    patch: LocalPatch & { type?: ObservationType },
  ): Promise<RoutedObservation | null>;
  delete(id: number): Promise<boolean>;
  pending(): number;
  drain(): Promise<{ sent: number; remaining: number }>;
  flushAll(timeoutMs: number): Promise<{ sent: number; remaining: number }>;
  prefetch(projectKey: string, workspace?: string): Promise<void>;
  start(opts?: { intervalMs?: number }): void;
  stop(): void;
  /** Settles background work (revalidations, drains). Tests and shutdown. */
  idle(): Promise<void>;
}

function defaultReadFile(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf-8") : null;
  } catch {
    return null;
  }
}

const nothing = async () => ({ sent: 0, remaining: 0 });

function disabledClient(config: ClientConfig): KnowledgeClient {
  return {
    enabled: false,
    thin: false,
    config,
    routeFor: async () => null,
    owns: () => false,
    addObservation: () =>
      Promise.reject(new Error("knowledge client disabled")),
    search: async () => [],
    context: async () => ({ markdown: "", hasMemory: false }),
    timeline: async () => null,
    stats: async () => null,
    get: async () => [],
    update: async () => null,
    delete: async () => false,
    pending: () => 0,
    drain: nothing,
    flushAll: nothing,
    prefetch: async () => {},
    start: () => {},
    stop: () => {},
    idle: async () => {},
  };
}

export function createKnowledgeClient(
  deps: KnowledgeClientDeps,
): KnowledgeClient {
  const readFile = deps.readFile ?? defaultReadFile;
  const homedir = deps.homedir ?? osHomedir;
  const config = loadClientConfig({ env: deps.env, readFile, homedir });
  if (config.mode === "local" || config.servers.length === 0) {
    return disabledClient(config);
  }

  const now = deps.now ?? Date.now;
  const home = configHome(deps.env, homedir);
  const db = deps.store.getRawDb();
  const outbox = openOutbox({ memoryDb: db, env: deps.env, now }).store;
  const handles = new HandleStore(db);
  const cache = new ReadCache(db, now);
  const inflight = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    const q = p.catch(() => {}).finally(() => inflight.delete(q));
    inflight.add(q);
  };

  const servers = new Map<
    string,
    { http: KnowledgeHttp; bearer: () => string | null }
  >();
  const serverHandle = (name: string): ServerHandle | null => {
    const server = config.servers.find((s) => s.name === name);
    if (!server) return null;
    let s = servers.get(name);
    if (!s) {
      const bearer = () =>
        bearerFor(server, { env: deps.env, readFile, home, now }).token;
      const http = new KnowledgeHttp(server, bearer, {
        fetch: deps.fetch,
        now,
        sleep: deps.sleep,
        random: deps.random,
      });
      http.onReconnect(() => track(drain()));
      s = { http, bearer };
      servers.set(name, s);
    }
    return {
      server,
      http: s.http,
      scope: principalScope(server.url, s.bearer()),
    };
  };

  const resolver = createResolver({
    config,
    http: (s) => serverHandle(s.name)!.http,
    portableId:
      deps.portableId ??
      ((key, env) => portableProjectId(key, { env, memo: true })),
    env: deps.env,
    launchProject: deps.launchProject ?? null,
    readFile,
    associations: new AssociationCache({
      path: join(home, "knowledge-associations.json"),
      ttlMs: config.associationTtlMs,
      now,
    }),
    notify: (n) => deps.notify?.(n),
    now,
  });

  const projectKeysOf = (projectId: string): string[] =>
    (
      db
        .prepare(
          "SELECT DISTINCT project_path FROM knowledge_sync_state WHERE project_id = ?",
        )
        .all(projectId) as Array<{ project_path: string }>
    ).map((r) => r.project_path);

  const core: Core = {
    store: deps.store,
    service: deps.service,
    db,
    outbox,
    handles,
    cache,
    config,
    homedir: homedir(),
    now,
    server: serverHandle,
    markUnassigned: (projectId, writable) => {
      for (const k of projectKeysOf(projectId)) {
        resolver.markUnassigned(k, writable);
      }
    },
    track,
  };

  const drainDeps: DrainDeps = {
    outbox,
    http: (route) => serverHandle(route)?.http ?? null,
    remoteIdFor: (route, uid) =>
      handles.remoteIdFor(route, uid) ??
      (
        db
          .prepare("SELECT remote_id FROM observations WHERE uid = ?")
          .get(uid) as { remote_id: number | null } | null
      )?.remote_id ??
      null,
    onCreated: (row, res) => recordCreated(core, row.route, row.uid, res),
    onUnassigned: (_route, projectId, err) =>
      core.markUnassigned(projectId, err.writableNamespaces ?? []),
    now,
  };

  let draining: Promise<{ sent: number; remaining: number }> | null = null;
  function drain() {
    if (!draining) {
      draining = drainOutbox(drainDeps)
        .then((r) => ({ sent: r.sent, remaining: r.remaining }))
        .finally(() => {
          draining = null;
        });
    }
    return draining;
  }

  const routeFor = async (
    projectKey: string,
    workspace = projectKey,
  ): Promise<RouteCtx | null> => {
    const r = await resolver.resolveProject(projectKey);
    if (!r || r.kind !== "routed") return null;
    const srv = serverHandle(r.server.name);
    if (!srv) return null;
    return {
      projectKey,
      workspace,
      route: r.server.name,
      projectId: r.projectId,
      namespace: r.namespace,
      displayName: r.displayName,
      server: srv.server,
      http: srv.http,
      scope: srv.scope,
    };
  };

  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    enabled: true,
    thin: true,
    config,
    routeFor,
    owns: isHandle,
    addObservation: (r, input) => addObservation(core, r, input),
    search: (r, q, o) => searchRemote(core, r, q, o),
    context: (r, input) => contextRemote(core, r, input),
    timeline: (anchor, depth) => timelineRemote(core, anchor, depth),
    stats: (r) => statsRemote(r),
    get: (ids) => getObservations(core, ids),
    update: (id, patch) => updateObservation(core, id, patch),
    delete: (id) => deleteObservation(core, id),
    pending: () => outbox.count(),
    drain,
    flushAll: (timeoutMs) =>
      flushAll({
        ...drainDeps,
        db,
        timeoutMs,
        payloadFor: (localId, uid, state) => {
          const obs = deps.store.getObservation(localId);
          const srv = serverHandle(state.route);
          if (!obs || !srv) return null;
          return payloadContextPayload(core, obs, uid, state.projectPath, srv);
        },
      }),
    async prefetch(projectKey, workspace = projectKey) {
      const r = await routeFor(projectKey, workspace);
      if (r) await contextRemote(core, r, { workspace });
    },
    start(opts = {}) {
      if (timer) return;
      timer = setInterval(() => track(drain()), opts.intervalMs ?? 30_000);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
    },
    async idle() {
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    },
  };
}

function payloadContextPayload(
  core: Core,
  obs: Parameters<typeof toCreatePayload>[0],
  uid: string,
  projectPath: string,
  srv: ServerHandle,
): Record<string, unknown> | null {
  try {
    return toCreatePayload(
      obs,
      uid,
      payloadContext(core, projectPath, projectPath, { server: srv.server }),
    ) as Record<string, unknown>;
  } catch {
    return null;
  }
}
