/**
 * Remote knowledge backend, write side (Phase 5, Task 7): add, get, update
 * and delete for routed projects.
 *
 * - add: the row is written locally first (`addObservationDeduped`, its
 *   `uid` set once), the create is committed to the outbox, then sent at
 *   once with a short budget. Success records `remote_id`; failure leaves
 *   the row queued for the drainer. The caller always gets a handle.
 * - Handles (≥ `HANDLE_BASE`) name routed rows; ids below it are local and
 *   never reach a server. A server-`deduped` handle is shared: deleting it
 *   never sends a remote DELETE.
 */
import type { Database } from "bun:sqlite";
import type { MemoryStore } from "../../memory/store.js";
import type { MemoryService } from "../../memory/service.js";
import type {
  CreateObservation,
  Observation as LocalObservation,
} from "../../memory/types.js";
import type { ObservationWriteResponse } from "../protocol/index.js";
import type { ClientConfig, ServerConfig } from "./config.js";
import { ensureObservationUid } from "./drain.js";
import type { HandleStore } from "./handles.js";
import { KnowledgeHttpError, type KnowledgeHttp } from "./http.js";
import type { Binding, OutboxStore } from "./outbox.js";
import { toCreatePayload, type PayloadContext } from "./payload.js";
import {
  sharedFlag,
  storeVisibility,
  type WriteOptions,
} from "./backend-team.js";
import type { ReadCache } from "./cache.js";

export interface ServerHandle {
  server: ServerConfig;
  http: KnowledgeHttp;
  scope: string;
}

/** Everything the backend functions share (built by `createKnowledgeClient`). */
export interface Core {
  store: MemoryStore;
  service: MemoryService;
  db: Database;
  outbox: OutboxStore;
  handles: HandleStore;
  cache: ReadCache;
  config: ClientConfig;
  homedir: string;
  now: () => number;
  server(name: string): ServerHandle | null;
  markUnassigned(projectId: string, writable: string[]): void;
  /** Phase 6: the binding of a row queued now (drain-time re-check). */
  bind?(route: string, projectId: string): Binding | null;
  /** Keep a background promise alive until `idle()`. */
  track(p: Promise<unknown>): void;
}

/** A routed project, as resolved for one request. */
export interface RouteCtx {
  projectKey: string;
  workspace: string;
  route: string;
  projectId: string;
  namespace: string | null;
  displayName: string | null;
  server: ServerConfig;
  http: KnowledgeHttp;
  scope: string;
}

export type RoutedObservation = LocalObservation & {
  remoteId?: number | null;
  author?: string;
  visibility?: string;
  remote?: true;
};

export interface WriteResult {
  observation: RoutedObservation;
  id: number;
  localId: number;
  remoteId: number | null;
  uid: string | null;
  deduplicated: boolean;
  deduplicable: boolean;
}

const SEND_TIMEOUT_MS = 2000;
export const SHORT_CALL = { timeoutMs: SEND_TIMEOUT_MS, retries: 0 };

export function payloadContext(
  core: Core,
  projectKey: string,
  workspace: string,
  extra: {
    server?: ServerConfig;
    displayName?: string | null;
    namespace?: string | null;
  } = {},
): PayloadContext {
  return {
    repoRoots: [...new Set([workspace, projectKey])],
    home: core.homedir,
    displayName: extra.displayName ?? null,
    namespace: extra.namespace ?? null,
    userVisibility: core.config.visibility,
    serverVisibility: extra.server?.visibility,
  };
}

export function ensureSyncState(core: Core, r: RouteCtx): void {
  const max = core.db
    .prepare("SELECT COALESCE(MAX(id), 0) AS m FROM observations")
    .get() as { m: number };
  core.db
    .prepare(
      `INSERT OR IGNORE INTO knowledge_sync_state
         (project_path, route, project_id, watermark_id, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    .run(r.projectKey, r.route, r.projectId, max.m, core.now());
}

/** A create reached the server (immediate send or drainer). */
export function recordCreated(
  core: Core,
  route: string,
  uid: string | null,
  res: ObservationWriteResponse,
): void {
  if (!uid) return;
  core.db
    .prepare("UPDATE observations SET remote_id = ? WHERE uid = ?")
    .run(res.id, uid);
  core.handles.attachRemote(route, uid, res.id, res.status === "deduped");
}

export function asHttpError(e: unknown): KnowledgeHttpError {
  return e instanceof KnowledgeHttpError
    ? e
    : new KnowledgeHttpError("NETWORK", 0, String(e));
}

async function sendNow(core: Core, r: RouteCtx, uid: string): Promise<void> {
  const row = core.outbox
    .pendingCreates(r.route, r.projectId)
    .find((x) => x.uid === uid);
  if (!row) return;
  try {
    const res = await r.http.createObservation(
      r.projectId,
      row.payload as never,
      SHORT_CALL,
    );
    recordCreated(core, r.route, uid, res);
    core.outbox.markSent(row.id);
  } catch (e) {
    const err = asHttpError(e);
    if (err.code === "PROJECT_UNASSIGNED") {
      core.outbox.markFailed(row.id, err.message);
      core.markUnassigned(r.projectId, err.writableNamespaces ?? []);
    } else if (err.transient) {
      core.outbox.markFailed(row.id, err.message);
    } else {
      core.outbox.park(row.id, err.message);
    }
  }
}

function localKeys(core: Core, id: number) {
  return core.db
    .prepare("SELECT uid, remote_id FROM observations WHERE id = ?")
    .get(id) as { uid: string | null; remote_id: number | null } | null;
}

/** Add an observation to a routed project. Never throws for the network. */
export async function addObservation(
  core: Core,
  r: RouteCtx,
  input: CreateObservation,
  opts: WriteOptions = {},
): Promise<WriteResult> {
  ensureSyncState(core, r);
  const res = core.service.addObservationDeduped(input);
  const local = res.observation;
  const base = {
    localId: local.id,
    deduplicated: res.deduplicated,
    deduplicable: res.deduplicable,
  };
  if (res.deduplicated) {
    // An existing row absorbed the sighting: nothing new to send.
    const k = localKeys(core, local.id);
    const id = !k?.uid
      ? local.id
      : k.remote_id !== null
        ? core.handles.forRemote(
            r.scope,
            r.route,
            r.projectId,
            k.remote_id,
            k.uid,
          )
        : core.handles.forPending(
            r.scope,
            r.route,
            r.projectId,
            k.uid,
            local.id,
          );
    return {
      ...base,
      id,
      uid: k?.uid ?? null,
      remoteId: k?.remote_id ?? null,
      observation: { ...local, id, remoteId: k?.remote_id ?? null },
    };
  }
  const uid = ensureObservationUid(core.db, local.id)!;
  // Phase 6: an explicit visibility is the row's own, so it wins at send.
  if (opts.visibility) storeVisibility(core.db, local.id, opts.visibility);
  const created = toCreatePayload(
    { ...local, visibility: opts.visibility ?? null },
    uid,
    payloadContext(core, r.projectKey, r.workspace, {
      server: r.server,
      displayName: r.displayName,
      namespace: r.namespace,
    }),
  );
  const payload = { ...created, ...sharedFlag(local.type, opts) };
  const handle = core.handles.forPending(
    r.scope,
    r.route,
    r.projectId,
    uid,
    local.id,
  );
  // Committed before the caller is acknowledged (approval condition 2).
  core.outbox.enqueueCreate({
    route: r.route,
    projectId: r.projectId,
    uid,
    payload: payload as Record<string, unknown>,
    localId: local.id,
    binding: {
      url: r.server.url,
      scope: r.scope,
      projectKey: r.projectKey,
      projectId: r.projectId,
      namespace: r.namespace,
    },
  });
  if (!r.http.isDown()) await sendNow(core, r, uid);
  const remoteId = core.handles.get(handle)?.remoteId ?? null;
  return {
    ...base,
    id: handle,
    uid,
    remoteId,
    observation: { ...local, id: handle, remoteId },
  };
}

/** A local row as a create body for `srv` (null when it cannot be built). */
export function payloadContextPayload(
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
