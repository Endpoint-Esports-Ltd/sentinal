/**
 * Remote knowledge backend, row operations (Phase 5, Task 7): get, update
 * and delete by id. Ids below `HANDLE_BASE` are local and never reach a
 * server; handles go to the server that issued them (same principal scope
 * only), fall back to the read cache offline, and queue writes in the
 * outbox. A server-`deduped` (shared) handle never sends a remote DELETE.
 */
import type { ObservationType } from "../../memory/types.js";
import type { Observation as RemoteObservation } from "../protocol/index.js";
import {
  asHttpError,
  payloadContext,
  SHORT_CALL,
  type Core,
  type RoutedObservation,
  type ServerHandle,
} from "./backend.js";
import { isHandle, type HandleRow } from "./handles.js";
import type { Binding } from "./outbox.js";
import { toPatchPayload, type LocalPatch } from "./payload.js";

function fromRemote(o: RemoteObservation, handle: number): RoutedObservation {
  return {
    id: handle,
    remoteId: o.id,
    sessionId: o.sessionId,
    projectPath: o.projectId,
    timestamp: o.timestamp,
    type: o.type as ObservationType,
    title: o.title,
    content: o.content,
    filePaths: o.filePaths,
    tags: o.tags,
    metadata: o.metadata,
    qualityScore: o.qualityScore,
    invalidatedAt: o.invalidatedAt,
    supersededBy: o.supersededBy,
    lastUsedAt: o.lastUsedAt,
    useCount: o.useCount,
    author: o.author,
    visibility: o.visibility,
    remote: true,
  };
}

/** Observations by id: local ids locally, handles from their server. */
export async function getObservations(
  core: Core,
  ids: readonly number[],
): Promise<RoutedObservation[]> {
  const out = new Map<number, RoutedObservation>();
  const localIds = ids.filter((id) => !isHandle(id));
  for (const o of core.service.getObservations(localIds)) out.set(o.id, o);

  const groups = new Map<
    string,
    { srv: ServerHandle; pid: string; byRemote: Map<number, number> }
  >();
  for (const id of ids) {
    if (!isHandle(id)) continue;
    const h = core.handles.get(id);
    if (!h) continue;
    if (h.remoteId === null) {
      const o =
        h.localId !== null ? core.service.getObservation(h.localId) : null;
      if (o) out.set(id, { ...o, id, remoteId: null });
      continue;
    }
    const srv = core.server(h.route);
    if (!srv || srv.scope !== h.scope) continue;
    const key = `${h.route}\0${h.projectId}`;
    let g = groups.get(key);
    if (!g) {
      g = { srv, pid: h.projectId, byRemote: new Map() };
      groups.set(key, g);
    }
    g.byRemote.set(h.remoteId, id);
  }
  for (const g of groups.values()) {
    const remoteIds = [...g.byRemote.keys()];
    try {
      for (let i = 0; i < remoteIds.length; i += 100) {
        const rows = await g.srv.http.getObservations(
          g.pid,
          remoteIds.slice(i, i + 100),
          { timeoutMs: 3000, retries: 0 },
        );
        core.cache.putRows(g.srv.scope, g.pid, rows);
        for (const o of rows) {
          const handle = g.byRemote.get(o.id);
          if (handle !== undefined) out.set(handle, fromRemote(o, handle));
        }
      }
    } catch {
      for (const [rid, handle] of g.byRemote) {
        const c = core.cache.getRow(g.srv.scope, rid);
        if (!c || out.has(handle)) continue;
        out.set(handle, {
          id: handle,
          remoteId: rid,
          sessionId: "",
          projectPath: c.projectId,
          timestamp: c.timestamp,
          type: c.type,
          title: c.title,
          content: c.content ?? c.title,
          filePaths: c.filePaths,
          tags: [],
          metadata: {},
          qualityScore: 1,
          author: c.author ?? undefined,
          visibility: c.visibility ?? undefined,
          remote: true,
        });
      }
    }
  }
  return ids.flatMap((id) => {
    const o = out.get(id);
    return o ? [o] : [];
  });
}

/** Phase 6: the binding for a queued patch/delete of a handle. */
function bound(core: Core, h: HandleRow): { binding?: Binding } {
  const b = core.bind?.(h.route, h.projectId);
  return b ? { binding: b } : {};
}

function rootsFor(core: Core, projectId: string): string {
  const r = core.db
    .prepare(
      "SELECT project_path FROM knowledge_sync_state WHERE project_id = ? LIMIT 1",
    )
    .get(projectId) as { project_path: string } | null;
  return r?.project_path ?? "";
}

/**
 * The handle's server, only while it still answers for the principal that
 * issued the handle (same url + bearer). Anything else is refused: a
 * repointed or re-tokened route must never receive another scope's ids.
 */
function ownServer(core: Core, h: HandleRow): ServerHandle | null {
  const srv = core.server(h.route);
  return srv && srv.scope === h.scope ? srv : null;
}

/**
 * Update a handle: remote first (queued when the server is unreachable),
 * then the local copy. A refusal leaves everything unchanged → null.
 */
export async function updateObservation(
  core: Core,
  id: number,
  patch: LocalPatch & { type?: ObservationType },
): Promise<RoutedObservation | null> {
  const h = core.handles.get(id);
  if (!h) return null;
  const srv = ownServer(core, h);
  if (!srv) return null;
  const root = rootsFor(core, h.projectId);
  const { type: _type, ...rest } = patch;
  const wire = toPatchPayload(
    rest,
    payloadContext(core, root || core.homedir, root || core.homedir),
  );
  if (Object.keys(wire).length > 0) {
    if (h.remoteId === null) {
      if (!h.uid) return null;
      core.outbox.enqueuePatch({
        route: h.route,
        projectId: h.projectId,
        ...bound(core, h),
        uid: h.uid,
        patch: wire,
      });
    } else {
      try {
        await srv.http.patchObservation(
          h.projectId,
          h.remoteId,
          wire,
          SHORT_CALL,
        );
        core.cache.deleteRow(srv.scope, h.remoteId);
      } catch (e) {
        const err = asHttpError(e);
        if (!err.transient) return null;
        core.outbox.enqueuePatch({
          route: h.route,
          projectId: h.projectId,
          ...bound(core, h),
          targetRemoteId: h.remoteId,
          patch: wire,
        });
      }
    }
  }
  if (h.localId !== null) core.service.updateObservation(h.localId, patch);
  const [after] = await getObservations(core, [id]);
  if (!after) return null;
  const changed = Object.fromEntries(
    Object.entries(patch).filter(([, v]) => v !== undefined),
  );
  return { ...after, ...changed };
}

/**
 * Delete a handle. A queued create is cancelled; a shared (server-deduped)
 * row is never deleted remotely. The local copy goes only once the remote
 * delete succeeded or was queued; a refusal keeps everything → false.
 */
export async function deleteObservation(
  core: Core,
  id: number,
): Promise<boolean> {
  const h = core.handles.get(id);
  if (!h) return false;
  const srv = ownServer(core, h);
  if (!srv) return false;
  const dropLocal = () => {
    if (h.localId !== null) core.service.deleteObservation(h.localId);
  };
  if (h.uid && core.outbox.hasCreate(h.route, h.uid)) {
    core.outbox.enqueueDelete({
      route: h.route,
      projectId: h.projectId,
      ...bound(core, h),
      uid: h.uid,
    });
    dropLocal();
    return true;
  }
  if (h.shared || h.remoteId === null) {
    dropLocal();
    return true;
  }
  try {
    await srv.http.deleteObservation(h.projectId, h.remoteId, SHORT_CALL);
  } catch (e) {
    const err = asHttpError(e);
    if (err.status !== 404) {
      if (!err.transient) return false;
      core.outbox.enqueueDelete({
        route: h.route,
        projectId: h.projectId,
        ...bound(core, h),
        targetRemoteId: h.remoteId,
      });
    }
  }
  core.cache.deleteRow(srv.scope, h.remoteId);
  dropLocal();
  return true;
}
