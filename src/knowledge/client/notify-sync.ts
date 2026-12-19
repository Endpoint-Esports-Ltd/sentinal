/**
 * Notification mirror (Phase 6): a routed project's unread server
 * notifications — the project's own and its namespace's global ones — are
 * copied into the local `notifications` table (source `knowledge-server`,
 * the project's key), so both targets' existing session-start digest shows
 * them. `knowledge_notification_mirror` maps remote → local per principal
 * scope, so each appears once; once the digest marks the local row read,
 * the next pass marks it read on the server (read state is per principal).
 *
 * Never throws; a server that is down inserts and pushes nothing.
 */
import type { Database } from "bun:sqlite";
import type { NotificationType } from "../../memory/types.js";
import type { Notification as RemoteNotification } from "../protocol/index.js";
import type { KnowledgeHttp } from "./http.js";

export const MIRROR_SOURCE = "knowledge-server";

export interface NotifyRoute {
  projectKey: string;
  projectId: string;
  namespace: string | null;
  http: KnowledgeHttp;
  scope: string;
}

export interface NotifySyncDeps {
  db: Database;
  store: {
    insertNotification(n: {
      type: NotificationType;
      title: string;
      message?: string | null;
      source?: string | null;
      projectPath?: string | null;
    }): { id: number };
  };
  now?: () => number;
}

const MAX_MESSAGE = 4000;

async function pushRead(
  deps: NotifySyncDeps,
  r: NotifyRoute,
  timeoutMs: number,
): Promise<number> {
  const ids = (
    deps.db
      .prepare(
        `SELECT m.remote_id AS id FROM knowledge_notification_mirror m
           JOIN notifications n ON n.id = m.local_id
          WHERE m.scope = ? AND m.read_pushed = 0 AND n.read = 1
          LIMIT 200`,
      )
      .all(r.scope) as Array<{ id: number }>
  ).map((x) => x.id);
  if (ids.length === 0) return 0;
  await r.http.markNotificationsRead(ids, { timeoutMs, retries: 0 });
  const mark = deps.db.prepare(
    "UPDATE knowledge_notification_mirror SET read_pushed = 1 WHERE scope = ? AND remote_id = ?",
  );
  deps.db.transaction(() => {
    for (const id of ids) mark.run(r.scope, id);
  })();
  return ids.length;
}

function mirror(
  deps: NotifySyncDeps,
  r: NotifyRoute,
  n: RemoteNotification,
): boolean {
  const seen = deps.db
    .prepare(
      "SELECT 1 FROM knowledge_notification_mirror WHERE scope = ? AND remote_id = ?",
    )
    .get(r.scope, n.id);
  if (seen || n.read) return false;
  const message = `${n.message ?? ""}${n.message ? "\n" : ""}[from ${n.author}]`;
  const now = (deps.now ?? Date.now)();
  deps.db.transaction(() => {
    const local = deps.store.insertNotification({
      type: n.type,
      title: n.title,
      message: message.slice(0, MAX_MESSAGE),
      source: MIRROR_SOURCE,
      projectPath: r.projectKey,
    });
    deps.db
      .prepare(
        `INSERT INTO knowledge_notification_mirror
           (scope, remote_id, local_id, project_key, read_pushed, created_at)
         VALUES (?, ?, ?, ?, 0, ?)`,
      )
      .run(r.scope, n.id, local.id, r.projectKey, now);
  })();
  return true;
}

/** One mirror pass for a routed project. */
export async function syncNotifications(
  deps: NotifySyncDeps,
  r: NotifyRoute,
  opts: { timeoutMs?: number } = {},
): Promise<{ inserted: number; pushed: number }> {
  const timeoutMs = opts.timeoutMs ?? 3000;
  let pushed = 0;
  let inserted = 0;
  try {
    pushed = await pushRead(deps, r, timeoutMs);
  } catch {
    /* retried next pass */
  }
  const lists: RemoteNotification[] = [];
  try {
    lists.push(
      ...(await r.http.listNotifications(
        r.projectId,
        { unread: true, limit: 50 },
        { timeoutMs, retries: 0 },
      )),
    );
    if (r.namespace) {
      lists.push(
        ...(await r.http.listNamespaceNotifications(
          r.namespace,
          { unread: true, limit: 50 },
          { timeoutMs, retries: 0 },
        )),
      );
    }
  } catch {
    /* whatever arrived is still mirrored */
  }
  const ordered = [...new Map(lists.map((n) => [n.id, n])).values()].sort(
    (a, b) => a.createdAt - b.createdAt,
  );
  for (const n of ordered) {
    try {
      if (mirror(deps, r, n)) inserted++;
    } catch {
      /* one bad row never stops the pass */
    }
  }
  return { inserted, pushed };
}
