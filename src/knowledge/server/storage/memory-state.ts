/**
 * Shared state of the in-memory storage fake, split out of `memory.ts` so
 * each Phase 4 domain (admin, specs, notifications, maintenance) can live
 * in its own module over the same maps.
 */
import type { Observation, ObservationIndex } from "../../protocol/index.js";
import type { Notification } from "../../protocol/server-notifications.js";
import type { Spec } from "../../protocol/server-specs.js";
import type { StoredRules, StoredSpecEvent } from "./server-types.js";
import type { Candidate, ProjectScope } from "./types.js";

export interface Row extends Observation {
  tenantId: string;
  dedupeSignature: string | null;
  identText: string;
  entityKeys: string[];
  embedText: string;
  /** Extra team authors whose identical writes deduped into this row. */
  authors: string[];
}

export interface Job {
  tenantId: string;
  projectId: string;
  attempts: number;
  runAfter: number;
  enqueuedAt: number;
  lastError?: string;
}

export interface AssignmentMeta {
  assignedAt: number;
  assignedBy: string;
}

export interface AliasRow {
  canonicalId: string;
  createdAt: number;
  createdBy: string;
}

export interface AuditRow {
  id: number;
  tenantId: string;
  at: number;
  actor: string;
  action: string;
  namespace: string | null;
  target: Record<string, unknown>;
}

export interface SpecRow extends Spec {
  tenantId: string;
  projectId: string;
}

export interface SpecEventRow extends StoredSpecEvent {
  tenantId: string;
  projectId: string;
  slug: string;
  seq: number;
}

export interface NotificationRow extends Omit<Notification, "read"> {
  tenantId: string;
}

export const key = (tenant: string, id: string) => `${tenant}\u0000${id}`;

export function createMemoryState(now: () => number) {
  const namespaces = new Map<string, Set<string>>();
  const projects = new Map<
    string,
    { generation: number; rowCount: number; displayName: string | null }
  >();
  const assignments = new Map<string, string>();
  const assignmentMeta = new Map<string, AssignmentMeta>();
  const rules = new Map<string, StoredRules>();
  const aliases = new Map<string, AliasRow>();
  const audit: AuditRow[] = [];
  /** key(tenant, project) + "\u0000" + slug → spec. */
  const specs = new Map<string, SpecRow>();
  /** key(tenant, uid) → event. */
  const specEvents = new Map<string, SpecEventRow>();
  /** key(tenant, uid) → notification. */
  const notifications = new Map<string, NotificationRow>();
  /** `${tenant}\u0000${id}\u0000${subject}` read markers. */
  const notificationReads = new Set<string>();
  let nextSeq = 1;
  const rows = new Map<number, Row>();
  const vectors = new Map<number, { model: string; vecs: Float32Array[] }[]>();
  const jobs = new Map<number, Job>();
  let nextRowId = 1;
  let nextAuditId = 1;

  const visible = (r: Row, ps: ProjectScope) =>
    r.tenantId === ps.tenantId &&
    r.projectId === ps.projectId &&
    (r.visibility === "team" || r.author === ps.subject);
  const visibleRows = (ps: ProjectScope) =>
    [...rows.values()].filter((r) => visible(r, ps));
  const projectByKey = (k: string) => {
    let p = projects.get(k);
    if (!p) {
      p = { generation: 0, rowCount: 0, displayName: null };
      projects.set(k, p);
    }
    return p;
  };
  const project = (ps: { tenantId: string; projectId: string }) =>
    projectByKey(key(ps.tenantId, ps.projectId));
  const byNewest = (a: Row, b: Row) => b.timestamp - a.timestamp || b.id - a.id;
  const toIndex = (r: Row): ObservationIndex => ({
    id: r.id,
    uid: r.uid,
    type: r.type,
    title: r.title,
    author: r.author,
    visibility: r.visibility,
    timestamp: r.timestamp,
    filePaths: r.filePaths,
  });
  const toCandidate = (r: Row, boost?: readonly string[]): Candidate => ({
    ...toIndex(r),
    qualityScore: r.qualityScore,
    lastUsedAt: r.lastUsedAt,
    useCount: r.useCount,
    invalidatedAt: r.invalidatedAt,
    supersededBy: r.supersededBy,
    shared: r.shared,
    entityMatch: !!boost?.some((k) => r.entityKeys.includes(k)),
  });
  const publicRow = (r: Row): Observation => {
    const {
      tenantId: _t,
      dedupeSignature: _d,
      identText: _i,
      entityKeys: _e,
      embedText: _x,
      authors: _a,
      ...obs
    } = r;
    return structuredClone(obs);
  };
  const writeAudit = (
    tenantId: string,
    actor: string,
    action: string,
    namespace: string | null,
    target: Record<string, unknown> = {},
  ) => {
    audit.push({
      id: nextAuditId++,
      tenantId,
      at: now(),
      actor,
      action,
      namespace,
      target,
    });
  };

  return {
    now,
    namespaces,
    projects,
    assignments,
    assignmentMeta,
    rules,
    aliases,
    audit,
    specs,
    specEvents,
    notifications,
    notificationReads,
    nextSeq: () => nextSeq++,
    rows,
    vectors,
    jobs,
    nextRowId: () => nextRowId++,
    visible,
    visibleRows,
    project,
    projectByKey,
    byNewest,
    toIndex,
    toCandidate,
    publicRow,
    writeAudit,
  };
}

export type MemoryState = ReturnType<typeof createMemoryState>;
