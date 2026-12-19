/**
 * In-memory `SpecStorage` + `NotificationStorage` (Phase 4) over the fake's
 * shared state: same semantics as storage/pg/specs.ts and
 * storage/pg/notifications.ts (all pass `runSpecsContract`).
 */
import type { Notification } from "../../protocol/server-notifications.js";
import type { Spec } from "../../protocol/server-specs.js";
import {
  key,
  type MemoryState,
  type NotificationRow,
  type SpecRow,
} from "./memory-state.js";
import type { NotificationStorage, SpecStorage } from "./server-types.js";
import { assertProjectScope, assertScope, type Scope } from "./types.js";

const specKey = (tenantId: string, projectId: string, slug: string) =>
  `${key(tenantId, projectId)}\u0000${slug}`;

interface FingerprintTask {
  position: number;
  title: string;
  status: string;
  startedAt?: number | null;
  completedAt?: number | null;
}

/**
 * The comparable content of a snapshot (what "unchanged" means). Tuples, not
 * objects: Postgres jsonb does not preserve key order.
 */
export function snapshotFingerprint(s: {
  title: string;
  status: string;
  type?: string | null;
  startedAt?: number | null;
  completedAt?: number | null;
  tasks: readonly FingerprintTask[];
}): string {
  return JSON.stringify([
    s.title,
    s.status,
    s.type ?? null,
    s.startedAt ?? null,
    s.completedAt ?? null,
    s.tasks.map((t) => [
      t.position,
      t.title,
      t.status,
      t.startedAt ?? null,
      t.completedAt ?? null,
    ]),
  ]);
}

const publicSpec = (r: SpecRow): Spec => {
  const { tenantId: _t, projectId: _p, ...spec } = r;
  return structuredClone(spec);
};

export function specMethods(st: MemoryState): SpecStorage {
  return {
    async upsertSpec(ps, slug, snap) {
      assertProjectScope(ps);
      const k = specKey(ps.tenantId, ps.projectId, slug);
      const prev = st.specs.get(k);
      const tasks = (snap.tasks ?? []).map((t) => ({
        position: t.position,
        title: t.title,
        status: t.status,
        startedAt: t.startedAt ?? null,
        completedAt: t.completedAt ?? null,
      }));
      const next: SpecRow = {
        tenantId: ps.tenantId,
        projectId: ps.projectId,
        slug,
        title: snap.title,
        status: snap.status,
        ...(snap.type !== undefined ? { type: snap.type } : {}),
        startedAt: snap.startedAt ?? null,
        completedAt: snap.completedAt ?? null,
        tasks,
        updatedAt: st.now(),
      };
      if (prev && snapshotFingerprint(prev) === snapshotFingerprint(next)) {
        return "unchanged";
      }
      st.specs.set(k, next);
      st.project(ps).generation += 1;
      return prev ? "updated" : "created";
    },
    async getSpec(ps, slug) {
      assertProjectScope(ps);
      const r = st.specs.get(specKey(ps.tenantId, ps.projectId, slug));
      return r ? publicSpec(r) : null;
    },
    async listSpecs(ps) {
      assertProjectScope(ps);
      return [...st.specs.values()]
        .filter(
          (r) => r.tenantId === ps.tenantId && r.projectId === ps.projectId,
        )
        .sort((a, b) => a.slug.localeCompare(b.slug))
        .map(publicSpec);
    },
    async appendSpecEvents(ps, slug, events) {
      assertProjectScope(ps);
      let inserted = 0;
      let duplicates = 0;
      for (const e of events) {
        const k = key(ps.tenantId, e.uid);
        if (st.specEvents.has(k)) {
          duplicates++;
          continue;
        }
        st.specEvents.set(k, {
          tenantId: ps.tenantId,
          projectId: ps.projectId,
          slug,
          uid: e.uid,
          type: e.type,
          payload: structuredClone(e.payload ?? {}),
          at: e.at,
          seq: st.nextSeq(),
        });
        inserted++;
      }
      return { inserted, duplicates };
    },
    async specEvents(ps, slug, q) {
      assertProjectScope(ps);
      return [...st.specEvents.values()]
        .filter(
          (e) =>
            e.tenantId === ps.tenantId &&
            e.projectId === ps.projectId &&
            e.slug === slug &&
            (q.before === undefined || e.at < q.before),
        )
        .sort((a, b) => b.at - a.at || b.seq - a.seq)
        .slice(0, q.limit)
        .map((e) => ({
          uid: e.uid,
          type: e.type,
          payload: structuredClone(e.payload),
          at: e.at,
        }));
    },
  };
}

export function notificationMethods(st: MemoryState): NotificationStorage {
  const readKey = (tenantId: string, id: number, subject: string) =>
    `${tenantId}\u0000${id}\u0000${subject}`;
  const list = (
    scope: Scope,
    mine: (r: NotificationRow) => boolean,
    q: { unread: boolean; limit: number },
  ): Notification[] => {
    const out: Notification[] = [];
    for (const r of st.notifications.values()) {
      if (r.tenantId !== scope.tenantId || !mine(r)) continue;
      const read = st.notificationReads.has(
        readKey(scope.tenantId, r.id, scope.subject),
      );
      if (q.unread && read) continue;
      const { tenantId: _t, ...pub } = r;
      out.push({ ...pub, read });
    }
    return out
      .sort((a, b) => b.createdAt - a.createdAt || b.id - a.id)
      .slice(0, q.limit);
  };
  return {
    async createNotification(scope, target, n) {
      assertScope(scope);
      const k = key(scope.tenantId, n.uid);
      const prev = st.notifications.get(k);
      if (prev) {
        return prev.namespace === target.namespace &&
          prev.projectId === target.projectId
          ? { id: prev.id, status: "replayed" }
          : { status: "uid_conflict" };
      }
      const id = st.nextSeq();
      st.notifications.set(k, {
        tenantId: scope.tenantId,
        id,
        uid: n.uid,
        type: n.type,
        title: n.title,
        message: n.message ?? null,
        source: n.source ?? null,
        specSlug: n.specSlug ?? null,
        namespace: target.namespace,
        projectId: target.projectId,
        author: scope.subject,
        createdAt: st.now(),
      });
      return { id, status: "created" };
    },
    async listNotifications(ps, q) {
      assertProjectScope(ps);
      return list(
        ps,
        (r) =>
          r.projectId === ps.projectId ||
          (r.projectId === null && r.namespace === ps.namespace),
        q,
      );
    },
    async listNamespaceNotifications(scope, namespace, q) {
      assertScope(scope);
      return list(
        scope,
        (r) => r.projectId === null && r.namespace === namespace,
        q,
      );
    },
    async markRead(scope, ids, namespaces, projects = "*") {
      assertScope(scope);
      const wanted = new Set(ids);
      let marked = 0;
      for (const r of st.notifications.values()) {
        if (r.tenantId !== scope.tenantId || !wanted.has(r.id)) continue;
        if (namespaces !== "*" && !namespaces.has(r.namespace)) continue;
        if (
          projects !== "*" &&
          r.projectId !== null &&
          !projects.has(r.projectId)
        ) {
          continue;
        }
        const rk = readKey(scope.tenantId, r.id, scope.subject);
        if (st.notificationReads.has(rk)) continue;
        st.notificationReads.add(rk);
        marked++;
      }
      return marked;
    },
  };
}
