/**
 * In-memory `KnowledgeStorage` for unit tests. Same semantics as the
 * Postgres implementation (both pass `runStorageContract`): tenant and
 * project isolation, D11 visibility, uid idempotency, sidecar-style dedupe,
 * generation counters and the lease-based embed queue. Full-text ranking is
 * a simple term-overlap count, which is enough for route and pipeline tests.
 */
import type { Observation, ObservationIndex } from "../../protocol/index.js";
import {
  AUTO_CAPTURE_DEDUP_WINDOW_MS,
  FIX_TITLE_DEDUP_WINDOW_MS,
  prepareObservation,
} from "./write-prep.js";
import {
  EMBED_LEASE_MS,
  MAX_EMBED_ATTEMPTS,
  assertJobScope,
  assertProjectScope,
  assertQueueScope,
  assertScope,
  type Candidate,
  type KnowledgeStorage,
  type ProjectScope,
} from "./types.js";
import { applyPatch, isInvalid, termScore } from "./memory-helpers.js";

export interface Row extends Observation {
  tenantId: string;
  dedupeSignature: string | null;
  identText: string;
  entityKeys: string[];
  embedText: string;
}

interface Job {
  tenantId: string;
  projectId: string;
  attempts: number;
  runAfter: number;
  lastError?: string;
}

const key = (tenant: string, pid: string) => `${tenant}\u0000${pid}`;

export interface MemoryStorage extends KnowledgeStorage {
  /** Test hook: create a namespace (Phase 4 adds the real admin API). */
  addNamespace(tenantId: string, name: string): void;
}

export function createMemoryStorage(
  opts: { now?: () => number } = {},
): MemoryStorage {
  const now = opts.now ?? Date.now;
  const namespaces = new Map<string, Set<string>>();
  const projects = new Map<string, { generation: number; rowCount: number }>();
  const assignments = new Map<string, string>();
  const rows = new Map<number, Row>();
  const vectors = new Map<number, { model: string; vecs: Float32Array[] }[]>();
  const jobs = new Map<number, Job>();
  let nextId = 1;

  const visible = (r: Row, ps: ProjectScope) =>
    r.tenantId === ps.tenantId &&
    r.projectId === ps.projectId &&
    (r.visibility === "team" || r.author === ps.subject);
  const visibleRows = (ps: ProjectScope) =>
    [...rows.values()].filter((r) => visible(r, ps));
  const project = (ps: ProjectScope) => {
    const k = key(ps.tenantId, ps.projectId);
    let p = projects.get(k);
    if (!p) {
      p = { generation: 0, rowCount: 0 };
      projects.set(k, p);
    }
    return p;
  };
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
      ...obs
    } = r;
    return structuredClone(obs);
  };

  return {
    addNamespace(tenantId, name) {
      const set = namespaces.get(tenantId) ?? new Set(["default"]);
      set.add(name);
      namespaces.set(tenantId, set);
    },
    async ensureTenant(scope) {
      assertScope(scope);
      if (!namespaces.has(scope.tenantId)) {
        namespaces.set(scope.tenantId, new Set(["default"]));
      }
    },
    async listNamespaces(scope) {
      assertScope(scope);
      return [...(namespaces.get(scope.tenantId) ?? [])].sort();
    },
    async getAssignment(scope, pid) {
      assertScope(scope);
      return assignments.get(key(scope.tenantId, pid)) ?? null;
    },
    async getAssignments(scope, pids) {
      assertScope(scope);
      const out = new Map<string, string>();
      for (const pid of pids) {
        const ns = assignments.get(key(scope.tenantId, pid));
        if (ns) out.set(pid, ns);
      }
      return out;
    },
    async assign(scope, pid, ns) {
      assertScope(scope);
      const k = key(scope.tenantId, pid);
      const current = assignments.get(k);
      if (current) return { status: "already", namespace: current };
      if (!namespaces.get(scope.tenantId)?.has(ns)) {
        throw new Error(`namespace ${ns} does not exist`);
      }
      assignments.set(k, ns);
      return { status: "assigned", namespace: ns };
    },

    async createObservation(ps, input) {
      assertProjectScope(ps);
      const existing = [...rows.values()].find(
        (r) => r.tenantId === ps.tenantId && r.uid === input.uid,
      );
      if (existing) {
        return visible(existing, ps) && existing.author === ps.subject
          ? { status: "replayed", observation: publicRow(existing) }
          : { status: "uid_conflict" };
      }
      const p = prepareObservation(input);
      const mine = visibleRows(ps).filter((r) => r.type === p.type);
      const dup =
        (p.dedupeSignature &&
          mine
            .filter(
              (r) =>
                r.dedupeSignature === p.dedupeSignature &&
                r.timestamp >= p.timestamp - AUTO_CAPTURE_DEDUP_WINDOW_MS,
            )
            .sort(byNewest)[0]) ||
        (p.titleDedupe &&
          mine
            .filter(
              (r) =>
                r.title === p.title &&
                r.metadata.source === p.metadata.source &&
                r.timestamp >= p.timestamp - FIX_TITLE_DEDUP_WINDOW_MS,
            )
            .sort(byNewest)[0]);
      if (dup) {
        dup.occurrences += 1;
        return { status: "deduped", observation: publicRow(dup) };
      }
      const row: Row = {
        id: nextId++,
        uid: p.uid,
        projectId: ps.projectId,
        sessionId: p.sessionId,
        type: p.type,
        title: p.title,
        content: p.content,
        filePaths: [...p.filePaths],
        tags: [...p.tags],
        metadata: { ...p.metadata },
        timestamp: p.timestamp,
        author: ps.subject,
        visibility: p.visibility,
        shared: p.shared ?? false,
        qualityScore: p.qualityScore ?? 1,
        citations: p.citations ?? [],
        validFrom: p.timestamp,
        invalidatedAt: null,
        supersededBy: null,
        lastUsedAt: null,
        useCount: 0,
        occurrences: 1,
        tenantId: ps.tenantId,
        dedupeSignature: p.dedupeSignature,
        identText: p.identText,
        entityKeys: p.entityKeys,
        embedText: p.embedText,
      };
      rows.set(row.id, row);
      jobs.set(row.id, {
        tenantId: ps.tenantId,
        projectId: ps.projectId,
        attempts: 0,
        runAfter: now(),
      });
      const proj = project(ps);
      proj.generation += 1;
      proj.rowCount += 1;
      return { status: "created", observation: publicRow(row) };
    },
    async getObservations(ps, ids, o = {}) {
      assertProjectScope(ps);
      const out: Observation[] = [];
      for (const id of ids) {
        const r = rows.get(id);
        if (!r || !visible(r, ps)) continue;
        if (o.markUsed) {
          r.useCount += 1;
          r.lastUsedAt = now();
        }
        out.push(publicRow(r));
      }
      return out;
    },
    async updateObservation(ps, id, patch) {
      assertProjectScope(ps);
      const r = rows.get(id);
      if (!r || !visible(r, ps)) return "not_found";
      if (patch.visibility && r.author !== ps.subject) return "forbidden";
      const reembed = applyPatch(r, patch);
      if (reembed) {
        vectors.delete(id);
        jobs.set(id, {
          tenantId: r.tenantId,
          projectId: r.projectId,
          attempts: 0,
          runAfter: now(),
        });
      }
      project(ps).generation += 1;
      return "ok";
    },
    async deleteObservation(ps, id) {
      assertProjectScope(ps);
      const r = rows.get(id);
      if (!r || !visible(r, ps)) return "not_found";
      rows.delete(id);
      vectors.delete(id);
      jobs.delete(id);
      const proj = project(ps);
      proj.generation += 1;
      proj.rowCount -= 1;
      return "ok";
    },
    async timeline(ps, opts) {
      assertProjectScope(ps);
      const { anchor, before, after } = opts;
      const list = visibleRows(ps)
        .sort((a, b) => a.timestamp - b.timestamp || a.id - b.id)
        .map(toIndex);
      if (anchor === undefined) return list.slice(-before || list.length);
      const i = list.findIndex((o) => o.id === anchor);
      if (i < 0) return [];
      return list.slice(Math.max(0, i - before), i + after + 1);
    },
    async stats(ps) {
      assertProjectScope(ps);
      const vis = visibleRows(ps);
      const byType: Record<string, number> = {};
      for (const r of vis) byType[r.type] = (byType[r.type] ?? 0) + 1;
      return {
        total: vis.length,
        byType,
        pendingEmbeddings: vis.filter((r) => jobs.has(r.id)).length,
      };
    },
    async recent(ps, n) {
      assertProjectScope(ps);
      return visibleRows(ps)
        .sort(byNewest)
        .slice(0, n)
        .map((r) => toCandidate(r));
    },
    async core(ps, n) {
      assertProjectScope(ps);
      return visibleRows(ps)
        .filter((r) => r.shared && !isInvalid(r, now()))
        .sort(byNewest)
        .slice(0, n)
        .map((r) => toCandidate(r));
    },
    async entityHits(ps, keys, n) {
      assertProjectScope(ps);
      return visibleRows(ps)
        .filter((r) => keys.some((k) => r.entityKeys.includes(k)))
        .sort(byNewest)
        .slice(0, n)
        .map((r) => toCandidate(r, keys));
    },
    async searchCandidates(ps, q) {
      assertProjectScope(ps);
      const pool = visibleRows(ps).filter(
        (r) =>
          (!q.types || q.types.includes(r.type)) &&
          (!q.author || r.author === q.author) &&
          (q.includeInvalid || !isInvalid(r, now())),
      );
      const fts = pool
        .map((r) => ({ r, score: termScore(r, q.terms) }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || byNewest(a.r, b.r))
        .slice(0, q.limit)
        .map((x) => toCandidate(x.r, q.boostKeys));
      const qv = q.queryVector;
      const vector = !qv
        ? []
        : pool
            .flatMap((r) => {
              const entry = vectors
                .get(r.id)
                ?.find((v) => v.model === q.modelId);
              if (!entry) return [];
              const sim = Math.max(
                ...entry.vecs.map((v) =>
                  v.reduce((s, x, i) => s + x * qv[i]!, 0),
                ),
              );
              return [{ r, sim }];
            })
            .sort((a, b) => b.sim - a.sim)
            .slice(0, q.limit)
            .map((x) => toCandidate(x.r, q.boostKeys));
      return { vector, fts };
    },
    async generation(ps) {
      assertProjectScope(ps);
      return projects.get(key(ps.tenantId, ps.projectId))?.generation ?? 0;
    },
    async pendingEmbeddings(ps) {
      assertProjectScope(ps);
      return visibleRows(ps).filter((r) => jobs.has(r.id)).length;
    },
    async rowCount(ps) {
      assertProjectScope(ps);
      return projects.get(key(ps.tenantId, ps.projectId))?.rowCount ?? 0;
    },

    async claimEmbedJobs(qs, n) {
      assertQueueScope(qs);
      const t = now();
      return [...jobs.entries()]
        .filter(([, j]) => j.runAfter <= t)
        .sort((a, b) => a[1].runAfter - b[1].runAfter)
        .slice(0, n)
        .map(([id, j]) => {
          j.runAfter = t + EMBED_LEASE_MS;
          j.attempts += 1;
          return {
            tenantId: j.tenantId,
            projectId: j.projectId,
            observationId: id,
            text: rows.get(id)!.embedText,
          };
        });
    },
    async storeVectors(js, id, vecs, model) {
      assertJobScope(js);
      const r = rows.get(id);
      if (!r || r.tenantId !== js.tenantId) return;
      const others = (vectors.get(id) ?? []).filter(
        (v) => v.model !== model.modelKey,
      );
      vectors.set(id, [...others, { model: model.modelKey, vecs: [...vecs] }]);
      jobs.delete(id);
    },
    async failEmbedJob(js, id, error) {
      assertJobScope(js);
      const j = jobs.get(id);
      if (!j || j.tenantId !== js.tenantId) return;
      j.lastError = error;
      j.runAfter = j.attempts >= MAX_EMBED_ATTEMPTS ? Infinity : now();
    },
    async ping() {
      return true;
    },
    async close() {},
  };
}
