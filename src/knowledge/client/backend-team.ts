/**
 * D11 team features of the knowledge client (Phase 6, Task 6):
 *
 * - write options: an explicit `visibility` is stored on the local row
 *   before the payload is built (so `visibilityFor` picks it); `shared`
 *   becomes the payload's `shared: true` for shareable types only — the
 *   same set the file channel accepts (decision / discovery / pattern);
 * - `shareObservation`: a queued create is patched in the outbox (`shared`,
 *   `visibility: team`); a remote private row is promoted first (author
 *   only), then shared; local ids are left to the file channel;
 * - `recordRemoteUse`: one background `POST …/usage` marks search hits used
 *   on the server (reads never count as uses);
 * - `withSharedMemory`: the file channel's entries a remote context does not
 *   already show, under `### Shared project memory`.
 */
import type { Database } from "bun:sqlite";
import { readSharedMemory } from "../../memory/shared.js";
import type { ObservationType } from "../../memory/types.js";
import type { Visibility } from "../protocol/index.js";
import {
  asHttpError,
  SHORT_CALL,
  type Core,
  type RouteCtx,
} from "./backend.js";
import { isHandle } from "./handles.js";

export const SHAREABLE_TYPES: ReadonlySet<string> = new Set([
  "decision",
  "discovery",
  "pattern",
]);

export interface WriteOptions {
  visibility?: Visibility;
  shared?: boolean;
}

export type ShareStatus =
  | "promoted"
  | "promoted+shared"
  | "shared"
  | "unchanged"
  | "queued"
  | "local"
  | "refused"
  | "unavailable";

export interface ShareResult {
  status: ShareStatus;
  message?: string;
}

export function storeVisibility(
  db: Database,
  localId: number,
  v: Visibility,
): void {
  db.prepare("UPDATE observations SET visibility = ? WHERE id = ?").run(
    v,
    localId,
  );
}

export function localVisibility(db: Database, localId: number): string | null {
  const r = db
    .prepare("SELECT visibility FROM observations WHERE id = ?")
    .get(localId) as { visibility: string | null } | null;
  return r?.visibility ?? null;
}

/** `shared: true` for the payload, only for a shareable type. */
export function sharedFlag(
  type: ObservationType,
  opts: WriteOptions | undefined,
): { shared?: true } {
  return opts?.shared && SHAREABLE_TYPES.has(type) ? { shared: true } : {};
}

const refused = (message: string): ShareResult => ({
  status: "refused",
  message,
});

function typeOf(core: Core, localId: number | null): string | null {
  if (localId === null) return null;
  return core.store.getObservation(localId)?.type ?? null;
}

/** Share (and, when private, promote) a routed observation. Never throws. */
export async function shareObservation(
  core: Core,
  id: number,
  opts: { shared?: boolean; promoteOnly?: boolean } = {},
): Promise<ShareResult> {
  if (opts.promoteOnly) return promoteObservation(core, id);
  const shared = opts.shared ?? true;
  if (!isHandle(id)) return { status: "local" };
  const h = core.handles.get(id);
  if (!h) return refused("unknown observation id");
  const srv = core.server(h.route);
  if (!srv || srv.scope !== h.scope) {
    return refused("the observation belongs to another server or principal");
  }
  const type = typeOf(core, h.localId);
  if (shared && type && !SHAREABLE_TYPES.has(type)) {
    return refused(`a ${type} cannot be shared (decision, discovery, pattern)`);
  }
  if (h.remoteId === null) {
    const create = h.uid
      ? core.outbox
          .pendingCreates(h.route, h.projectId)
          .find((r) => r.uid === h.uid)
      : undefined;
    if (!create) return refused("the observation is not queued for sending");
    const t = String(create.payload.type ?? "");
    if (shared && !SHAREABLE_TYPES.has(t)) {
      return refused(`a ${t} cannot be shared (decision, discovery, pattern)`);
    }
    core.outbox.enqueuePatch({
      route: h.route,
      projectId: h.projectId,
      uid: h.uid!,
      patch: shared ? { shared: true, visibility: "team" } : { shared: false },
    });
    if (h.localId !== null && shared) {
      storeVisibility(core.db, h.localId, "team");
    }
    return { status: "queued" };
  }
  let promoted = false;
  const cached = core.cache.getRow(srv.scope, h.remoteId);
  try {
    if (shared && cached?.visibility !== "team") {
      try {
        const p = await srv.http.promote(h.projectId, h.remoteId, SHORT_CALL);
        promoted = p.status === "updated";
      } catch (e) {
        // FORBIDDEN: the caller sees the row but is not its author — so it
        // is a team row already (a private row is visible to its author only).
        if (asHttpError(e).code !== "FORBIDDEN") throw e;
      }
    }
    const s = await srv.http.share(h.projectId, h.remoteId, shared, SHORT_CALL);
    core.cache.deleteRow(srv.scope, h.remoteId);
    if (h.localId !== null && promoted) {
      storeVisibility(core.db, h.localId, "team");
    }
    if (promoted) return { status: "promoted+shared" };
    return { status: s.status === "updated" ? "shared" : "unchanged" };
  } catch (e) {
    const err = asHttpError(e);
    if (err.code === "NOT_FOUND") {
      return refused(
        "not visible to you — only its author can promote a private observation",
      );
    }
    if (err.code === "FORBIDDEN") {
      return refused("only the author can promote a private observation");
    }
    if (err.transient) return { status: "unavailable", message: err.message };
    return refused(err.message);
  }
}

/** Private → team only (`sentinal knowledge promote` without `--shared`). */
async function promoteObservation(
  core: Core,
  id: number,
): Promise<ShareResult> {
  if (!isHandle(id)) return { status: "local" };
  const h = core.handles.get(id);
  if (!h) return refused("unknown observation id");
  const srv = core.server(h.route);
  if (!srv || srv.scope !== h.scope) {
    return refused("the observation belongs to another server or principal");
  }
  if (h.remoteId === null) {
    const queued =
      h.uid &&
      core.outbox
        .pendingCreates(h.route, h.projectId)
        .some((r) => r.uid === h.uid);
    if (!queued) return refused("the observation is not queued for sending");
    core.outbox.enqueuePatch({
      route: h.route,
      projectId: h.projectId,
      uid: h.uid!,
      patch: { visibility: "team" },
    });
    if (h.localId !== null) storeVisibility(core.db, h.localId, "team");
    return { status: "queued" };
  }
  try {
    const p = await srv.http.promote(h.projectId, h.remoteId, SHORT_CALL);
    core.cache.deleteRow(srv.scope, h.remoteId);
    if (h.localId !== null) storeVisibility(core.db, h.localId, "team");
    return { status: p.status === "updated" ? "promoted" : "unchanged" };
  } catch (e) {
    const err = asHttpError(e);
    if (err.code === "FORBIDDEN" || err.code === "NOT_FOUND") {
      return refused("only the author can promote a private observation");
    }
    if (err.transient) return { status: "unavailable", message: err.message };
    return refused(err.message);
  }
}

/**
 * Mark remote search hits used (`POST …/usage`, ≤ 100 ids), in the
 * background; failures are dropped. The rows are already cached by the
 * search / context response that produced them.
 */
export function recordRemoteUse(
  core: Core,
  r: RouteCtx,
  remoteIds: readonly number[],
): void {
  const ids = [...new Set(remoteIds)].slice(0, 100);
  if (ids.length === 0) return;
  core.track(
    r.http
      .markUsed(r.projectId, ids, { timeoutMs: 3000, retries: 0 })
      .catch(() => 0),
  );
}

/**
 * The file channel's entries whose titles the server text does not contain,
 * appended under `### Shared project memory`.
 */
export function withSharedMemory(markdown: string, workspace: string): string {
  let entries: ReturnType<typeof readSharedMemory>;
  try {
    entries = readSharedMemory(workspace);
  } catch {
    return markdown;
  }
  const extra = entries.filter((e) => e.title && !markdown.includes(e.title));
  if (extra.length === 0) return markdown;
  const lines = extra
    .slice(0, 50)
    .map(
      (e) =>
        `- [${e.type}] ${e.title}${e.content ? ` — ${e.content.slice(0, 300)}` : ""}`,
    );
  const head = markdown.trim() ? markdown : `## Sentinal Memory Context\n`;
  return `${head}\n\n### Shared project memory\n\n${lines.join("\n")}`;
}
