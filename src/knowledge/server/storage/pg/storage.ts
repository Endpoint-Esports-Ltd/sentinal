/**
 * `KnowledgeStorage` over Postgres (Bun.SQL), connected as the app role so
 * FORCE RLS applies. Composes the per-concern modules in this directory.
 */
import type { SQL } from "bun";
import {
  assertJobScope,
  assertProjectScope,
  assertQueueScope,
  assertScope,
  type KnowledgeStorage,
} from "../types.js";
import { claimEmbedJobs, failEmbedJob, storeVectors } from "./jobs.js";
import {
  createObservation,
  deleteObservation,
  getObservations,
  updateObservation,
} from "./observations.js";
import {
  assign,
  ensureTenant,
  getAssignments,
  listNamespaces,
  projectCounter,
} from "./projects.js";
import { candidateList, pendingEmbeddings, stats, timeline } from "./reads.js";
import { searchCandidates, type SearchSqlOptions } from "./search-sql.js";

export interface PgStorageOptions extends SearchSqlOptions {
  /** Model key recorded on queued embed jobs. */
  modelId?: string;
}

export function createPgStorage(
  sql: SQL,
  opts: PgStorageOptions,
): KnowledgeStorage {
  const modelId = opts.modelId ?? "default";
  return {
    async ensureTenant(scope) {
      assertScope(scope);
      await ensureTenant(sql, scope);
    },
    async listNamespaces(scope) {
      assertScope(scope);
      return listNamespaces(sql, scope);
    },
    async getAssignment(scope, projectId) {
      assertScope(scope);
      return (
        (await getAssignments(sql, scope, [projectId])).get(projectId) ?? null
      );
    },
    async getAssignments(scope, projectIds) {
      assertScope(scope);
      return getAssignments(sql, scope, projectIds);
    },
    async assign(scope, projectId, namespace, displayName) {
      assertScope(scope);
      return assign(sql, scope, projectId, namespace, displayName);
    },
    async createObservation(ps, input) {
      assertProjectScope(ps);
      return createObservation(sql, ps, input, modelId);
    },
    async getObservations(ps, ids, o = {}) {
      assertProjectScope(ps);
      return getObservations(sql, ps, ids, o.markUsed ?? false);
    },
    async updateObservation(ps, id, patch) {
      assertProjectScope(ps);
      return updateObservation(sql, ps, id, patch, modelId);
    },
    async deleteObservation(ps, id) {
      assertProjectScope(ps);
      return deleteObservation(sql, ps, id);
    },
    async timeline(ps, o) {
      assertProjectScope(ps);
      return timeline(sql, ps, o);
    },
    async stats(ps) {
      assertProjectScope(ps);
      return stats(sql, ps);
    },
    async recent(ps, n) {
      assertProjectScope(ps);
      return candidateList(sql, ps, "recent", n);
    },
    async core(ps, n) {
      assertProjectScope(ps);
      return candidateList(sql, ps, "core", n);
    },
    async entityHits(ps, keys, n) {
      assertProjectScope(ps);
      return candidateList(sql, ps, "entity", n, keys);
    },
    async searchCandidates(ps, q) {
      assertProjectScope(ps);
      return searchCandidates(sql, ps, q, opts);
    },
    async generation(ps) {
      assertProjectScope(ps);
      return projectCounter(sql, ps, "generation");
    },
    async pendingEmbeddings(ps) {
      assertProjectScope(ps);
      return pendingEmbeddings(sql, ps);
    },
    async rowCount(ps) {
      assertProjectScope(ps);
      return projectCounter(sql, ps, "row_count");
    },
    async claimEmbedJobs(qs, n) {
      assertQueueScope(qs);
      return claimEmbedJobs(sql, n);
    },
    async storeVectors(js, id, vectors, model) {
      assertJobScope(js);
      return storeVectors(sql, js, id, vectors, model);
    },
    async failEmbedJob(js, id, error) {
      assertJobScope(js);
      return failEmbedJob(sql, js, id, error);
    },
    async ping() {
      try {
        await sql`SELECT 1`;
        return true;
      } catch {
        return false;
      }
    },
    async close() {
      await sql.close();
    },
  };
}
