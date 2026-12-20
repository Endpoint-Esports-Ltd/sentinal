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
} from "../types.js";
import type { ServerStorage } from "../server-types.js";
import * as admin from "./admin.js";
import { maintain } from "./maintenance.js";
import { purgePrivate } from "./purge.js";
import * as team from "./team.js";
import * as notes from "./notifications.js";
import * as specs from "./specs.js";
import {
  claimEmbedJobs,
  failEmbedJob,
  releaseEmbedJobs,
  storeVectors,
} from "./jobs.js";
import {
  createObservation,
  deleteObservation,
  getObservations,
  markUsed,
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
import { searchCandidates } from "./search-run.js";
import type { SearchSqlOptions } from "./search-sql.js";

export interface PgStorageOptions extends SearchSqlOptions {
  /** Model key recorded on queued embed jobs. */
  modelId?: string;
}

export function createPgStorage(
  sql: SQL,
  opts: PgStorageOptions,
): ServerStorage {
  const modelId = opts.modelId ?? "default";
  return {
    async createNamespace(scope, name) {
      assertScope(scope);
      return admin.createNamespace(sql, scope, name);
    },
    async deleteNamespace(scope, name) {
      assertScope(scope);
      return admin.deleteNamespace(sql, scope, name);
    },
    async namespaceInfo(scope) {
      assertScope(scope);
      return admin.namespaceInfo(sql, scope);
    },
    async getRules(scope) {
      assertScope(scope);
      return admin.getRules(sql, scope);
    },
    async setRules(scope, ns, rules) {
      assertScope(scope);
      return admin.setRules(sql, scope, ns, rules);
    },
    async listAssignments(scope, ns) {
      assertScope(scope);
      return admin.listAssignments(sql, scope, ns);
    },
    async moveProject(scope, projectId, to) {
      assertScope(scope);
      return admin.moveProject(sql, scope, projectId, to);
    },
    async addAlias(scope, aliasId, canonicalId) {
      assertScope(scope);
      return admin.addAlias(sql, scope, aliasId, canonicalId);
    },
    async resolveAliases(scope, ids) {
      assertScope(scope);
      return admin.resolveAliases(sql, scope, ids);
    },
    async listAliases(scope) {
      assertScope(scope);
      return admin.listAliases(sql, scope);
    },
    async listAudit(scope, q) {
      assertScope(scope);
      return admin.listAudit(sql, scope, q);
    },
    async setShared(ps, id, shared) {
      assertProjectScope(ps);
      return team.setShared(sql, ps, id, shared);
    },
    async promote(ps, id) {
      assertProjectScope(ps);
      return team.promote(sql, ps, id);
    },
    async observationAuthors(ps, id) {
      assertProjectScope(ps);
      return team.observationAuthors(sql, ps, id);
    },
    async maintain(ps, req) {
      assertProjectScope(ps);
      return maintain(sql, ps, req);
    },
    async purgePrivate(ps, req) {
      assertProjectScope(ps);
      return purgePrivate(sql, ps, req);
    },
    async upsertSpec(ps, slug, snap) {
      assertProjectScope(ps);
      return specs.upsertSpec(sql, ps, slug, snap);
    },
    async getSpec(ps, slug) {
      assertProjectScope(ps);
      return specs.getSpec(sql, ps, slug);
    },
    async listSpecs(ps) {
      assertProjectScope(ps);
      return specs.listSpecs(sql, ps);
    },
    async appendSpecEvents(ps, slug, events) {
      assertProjectScope(ps);
      return specs.appendSpecEvents(sql, ps, slug, events);
    },
    async specEvents(ps, slug, q) {
      assertProjectScope(ps);
      return specs.specEvents(sql, ps, slug, q);
    },
    async createNotification(scope, target, n) {
      assertScope(scope);
      return notes.createNotification(sql, scope, target, n);
    },
    async listNotifications(ps, q) {
      assertProjectScope(ps);
      return notes.listNotifications(sql, ps, q);
    },
    async listNamespaceNotifications(scope, ns, q) {
      assertScope(scope);
      return notes.listNamespaceNotifications(sql, scope, ns, q);
    },
    async markRead(scope, ids, namespaces, projects) {
      assertScope(scope);
      return notes.markRead(sql, scope, ids, namespaces, projects);
    },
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
    async getObservations(ps, ids) {
      assertProjectScope(ps);
      return getObservations(sql, ps, ids);
    },
    async markUsed(ps, ids) {
      assertProjectScope(ps);
      return markUsed(sql, ps, ids);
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
    async releaseEmbedJobs(qs, jobs) {
      assertQueueScope(qs);
      return releaseEmbedJobs(sql, jobs);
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
