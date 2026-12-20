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
import {
  portableProjectId,
  type PortableProjectId,
} from "../../project/portable-id.js";
import { AssociationCache } from "./associations.js";
import {
  deleteObservation,
  getObservations,
  updateObservation,
} from "./backend-rows.js";
import {
  addObservation,
  ensureSyncState,
  payloadContextPayload,
  recordCreated,
  type Core,
  type RouteCtx,
  type RoutedObservation,
  type WriteResult,
} from "./backend.js";
import {
  contextRemote,
  searchRemote,
  statsRemote,
  timelineRemote,
  type RoutedSearchResult,
} from "./backend-read.js";
import { shareObservation } from "./backend-team.js";
import { ReadCache } from "./cache.js";
import {
  configHome,
  loadClientConfig,
  type Env,
  type FileReader,
} from "./config.js";
import { createGuard } from "./client-guard.js";
import { createNotifier } from "./client-notify.js";
import { createServerHandles } from "./client-servers.js";
import { oidcFor } from "./login-config.js";
import { createLoginRefresher } from "./login-refresh.js";
import { createSyncLoop } from "./client-sync.js";
import { DeadLetterStore } from "./dead-letter.js";
import {
  drainOutbox,
  flushAll,
  type DrainDeps,
  type SyncState,
} from "./drain.js";
import { backfillProject } from "./push.js";
import { HandleStore, isHandle } from "./handles.js";
import type { FetchFn } from "./http.js";
import { openOutbox } from "./outbox.js";
import { syncNotifications } from "./notify-sync.js";
import {
  remoteSpecMetrics,
  syncSpecs,
  type SpecSyncDeps,
} from "./spec-sync.js";
import { createResolver, type Notice } from "./resolve.js";

export { disabledClient, type KnowledgeClient } from "./client-api.js";
import { disabledClient, type KnowledgeClient } from "./client-api.js";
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
  /** Operational log line (sidecar log); never carries a secret. */
  log?: (message: string) => void;
  /** Canonical key of the project the process was launched in. */
  launchProject?: string | null;
  homedir?: () => string;
  readFile?: FileReader;
  portableId?: (projectKey: string, env: Env) => PortableProjectId;
}

function defaultReadFile(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf-8") : null;
  } catch {
    return null;
  }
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
  const opened = openOutbox({ memoryDb: db, env: deps.env, now });
  const outbox = opened.store;
  const deadLetters = new DeadLetterStore(opened.separate ?? db, outbox, now);
  const handles = new HandleStore(db);
  const cache = new ReadCache(db, now);
  const inflight = new Set<Promise<unknown>>();
  const track = (p: Promise<unknown>) => {
    const q = p.catch(() => {}).finally(() => inflight.delete(q));
    inflight.add(q);
  };

  const serverHandle = createServerHandles({
    config,
    env: deps.env,
    readFile,
    home,
    now,
    fetch: deps.fetch,
    sleep: deps.sleep,
    random: deps.random,
    onReconnect: () => track(drain()),
  });
  const associations = new AssociationCache({
    path: join(home, "knowledge-associations.json"),
    ttlMs: config.associationTtlMs,
    now,
  });

  const resolver = createResolver({
    config,
    http: (s) => serverHandle(s.name)!.http,
    portableId:
      deps.portableId ??
      ((key, env) => portableProjectId(key, { env, memo: true })),
    env: deps.env,
    launchProject: deps.launchProject ?? null,
    readFile,
    associations,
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

  const guard = createGuard({
    server: serverHandle,
    resolver,
    deadLetters,
    projectKeysOf,
    notify: (n) => deps.notify?.(n),
  });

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
    bind: (route, projectId) => guard.bind(route, projectId),
  };

  const drainDeps: DrainDeps = {
    ...guard.drainDeps,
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

  const specDeps: SpecSyncDeps = {
    db,
    home: homedir(),
    now,
    route: async (key) => {
      const r = await routeFor(key);
      return r
        ? {
            route: r.route,
            projectId: r.projectId,
            http: r.http,
            scope: r.scope,
          }
        : null;
    },
  };
  const refreshLogins = createLoginRefresher({
    names: config.servers.filter((s) => s.login).map((s) => s.name),
    oidc: (name) => oidcFor({ env: deps.env, readFile, homedir }, name),
    home,
    fetch: deps.fetch as never,
    now,
    log: deps.log,
  });
  const notifier = createNotifier({
    route: (key) => routeFor(key),
    sync: (r, o) => syncNotifications({ db, store: deps.store, now }, r, o),
    keys: () =>
      (
        db
          .prepare("SELECT DISTINCT project_path FROM knowledge_sync_state")
          .all() as Array<{ project_path: string }>
      ).map((r) => r.project_path),
    now,
  });
  const loop = createSyncLoop({
    track,
    ticks: [() => notifier.tick(), refreshLogins],
    specPass: async (key) => {
      if (key) {
        const r = await routeFor(key);
        if (!r) return { synced: 0, pending: 0 };
        ensureSyncState(core, r); // a project with specs but no memory yet
      }
      return syncSpecs(specDeps, { projectKey: key });
    },
  });

  const sweepDeps = {
    db,
    outbox,
    bindingFor: (state: SyncState) =>
      guard.bind(state.route, state.projectId, state.projectPath),
    payloadFor: (localId: number, uid: string, state: SyncState) => {
      const obs = deps.store.getObservation(localId);
      const srv = serverHandle(state.route);
      if (!obs || !srv) return null;
      return payloadContextPayload(core, obs, uid, state.projectPath, srv);
    },
  };
  let timer: ReturnType<typeof setInterval> | null = null;

  return {
    enabled: true,
    thin: true,
    config,
    routeFor,
    owns: isHandle,
    addObservation: (r, input, o) => addObservation(core, r, input, o),
    search: (r, q, o) => searchRemote(core, r, q, o),
    context: (r, input) => contextRemote(core, r, input),
    timeline: (anchor, depth, o) => timelineRemote(core, anchor, depth, o),
    share: (id, o) => shareObservation(core, id, o),
    stats: (r) => statsRemote(r),
    specMetrics: (key, slug) => remoteSpecMetrics(specDeps, key, slug),
    get: (ids) => getObservations(core, ids),
    update: (id, patch) => updateObservation(core, id, patch),
    delete: (id) => deleteObservation(core, id),
    pending: () => outbox.count(),
    deadLetters: () => deadLetters,
    operator: () => ({
      resolve: (key) => resolver.resolveProject(key),
      forget: (key) => resolver.forget(key),
      server: serverHandle,
      associations,
      writableFor: (key) => resolver.writableFor(key),
      outbox,
      backfill: (key, r, o) => {
        if (!o?.dryRun) ensureSyncState(core, r);
        const state = {
          projectPath: key,
          route: r.route,
          projectId: r.projectId,
        };
        return backfillProject(sweepDeps, state, o);
      },
      specs: (key) => syncSpecs(specDeps, { projectKey: key }),
    }),
    drain,
    flushAll: async (timeoutMs) => {
      const f = await flushAll({ ...drainDeps, ...sweepDeps, timeoutMs });
      const specs = await syncSpecs(specDeps);
      return { ...f, remaining: f.remaining + specs.pending };
    },
    async prefetch(projectKey, workspace = projectKey) {
      const r = await routeFor(projectKey, workspace);
      if (r) await contextRemote(core, r, { workspace });
      if (r) track(notifier.sync(projectKey));
    },
    syncNotifications: (key, o) => notifier.sync(key, o),
    start(opts = {}) {
      if (timer) return;
      loop.start();
      track(refreshLogins());
      timer = setInterval(() => {
        track(drain());
        track(loop.tick());
      }, opts.intervalMs ?? 30_000);
      timer.unref?.();
    },
    stop() {
      loop.stop();
      if (timer) clearInterval(timer);
      timer = null;
    },
    async idle() {
      while (inflight.size > 0) await Promise.allSettled([...inflight]);
    },
  };
}
