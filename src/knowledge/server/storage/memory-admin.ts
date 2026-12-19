/**
 * In-memory `AdminStorage` (Phase 4) over the fake's shared state: same
 * semantics as storage/pg/admin.ts (both pass `runAdminContract`).
 */
import { key, type MemoryState } from "./memory-state.js";
import type { AdminStorage, StoredRules } from "./server-types.js";
import { assertScope } from "./types.js";

const DEFAULT_NS = "default";

export function adminMethods(st: MemoryState): AdminStorage {
  const nsOf = (tenantId: string) => {
    let set = st.namespaces.get(tenantId);
    if (!set) {
      set = new Set([DEFAULT_NS]);
      st.namespaces.set(tenantId, set);
    }
    return set;
  };
  const assignedIn = (tenantId: string, ns: string) =>
    [...st.assignments.entries()].filter(
      ([k, v]) => v === ns && k.startsWith(`${tenantId}\u0000`),
    );
  const isCanonical = (tenantId: string, id: string) =>
    [...st.aliases.entries()].some(
      ([k, a]) => k.startsWith(`${tenantId}\u0000`) && a.canonicalId === id,
    );
  const rulesOf = (tenantId: string, ns: string): StoredRules | undefined =>
    st.rules.get(key(tenantId, ns));

  return {
    async createNamespace(scope, name) {
      assertScope(scope);
      const set = nsOf(scope.tenantId);
      if (set.has(name)) return "exists";
      set.add(name);
      st.writeAudit(scope.tenantId, scope.subject, "namespace.create", name);
      return "created";
    },
    async deleteNamespace(scope, name) {
      assertScope(scope);
      const set = nsOf(scope.tenantId);
      if (!set.has(name)) return "not_found";
      if (name === DEFAULT_NS) return "protected";
      if (assignedIn(scope.tenantId, name).length > 0) return "not_empty";
      set.delete(name);
      st.rules.delete(key(scope.tenantId, name));
      st.writeAudit(scope.tenantId, scope.subject, "namespace.delete", name);
      return "deleted";
    },
    async namespaceInfo(scope) {
      assertScope(scope);
      return [...nsOf(scope.tenantId)].sort().map((name) => {
        const rules = rulesOf(scope.tenantId, name);
        return {
          name,
          projects: assignedIn(scope.tenantId, name).length,
          ...(rules ? { rules: structuredClone(rules) } : {}),
        };
      });
    },
    async getRules(scope) {
      assertScope(scope);
      const out = new Map<string, StoredRules>();
      for (const ns of nsOf(scope.tenantId)) {
        const r = rulesOf(scope.tenantId, ns);
        if (r) out.set(ns, structuredClone(r));
      }
      return out;
    },
    async setRules(scope, ns, rules) {
      assertScope(scope);
      if (!nsOf(scope.tenantId).has(ns)) return "not_found";
      st.rules.set(key(scope.tenantId, ns), {
        projectIds: [...(rules.projectIds ?? [])],
        origins: [...(rules.origins ?? [])],
        autoPromoteThreshold: rules.autoPromoteThreshold ?? null,
      });
      st.writeAudit(scope.tenantId, scope.subject, "namespace.rules", ns, {
        projectIds: rules.projectIds?.length ?? 0,
        origins: rules.origins ?? [],
        autoPromoteThreshold: rules.autoPromoteThreshold ?? null,
      });
      return "ok";
    },
    async listAssignments(scope, ns) {
      assertScope(scope);
      return assignedIn(scope.tenantId, ns)
        .map(([k]) => {
          const projectId = k.slice(scope.tenantId.length + 1);
          const meta = st.assignmentMeta.get(k);
          return {
            projectId,
            namespace: ns,
            displayName: st.projects.get(k)?.displayName ?? null,
            assignedAt: meta?.assignedAt ?? 0,
            assignedBy: meta?.assignedBy ?? "",
          };
        })
        .sort((a, b) => a.projectId.localeCompare(b.projectId));
    },
    async moveProject(scope, projectId, to) {
      assertScope(scope);
      const k = key(scope.tenantId, projectId);
      const from = st.assignments.get(k);
      if (!from) return { status: "not_found" };
      if (!nsOf(scope.tenantId).has(to)) return { status: "no_namespace" };
      if (from === to) return { status: "unchanged", from };
      st.assignments.set(k, to);
      st.projectByKey(k).generation += 1;
      st.writeAudit(scope.tenantId, scope.subject, "project.move", to, {
        projectId,
        from,
      });
      return { status: "moved", from };
    },
    async addAlias(scope, aliasId, canonicalId) {
      assertScope(scope);
      const t = scope.tenantId;
      const existing = st.aliases.get(key(t, aliasId));
      if (existing) {
        return existing.canonicalId === canonicalId ? "exists" : "conflict";
      }
      const canonicalNs = st.assignments.get(key(t, canonicalId));
      if (
        st.assignments.has(key(t, aliasId)) ||
        st.projects.has(key(t, aliasId)) ||
        isCanonical(t, aliasId) ||
        st.aliases.has(key(t, canonicalId)) ||
        !canonicalNs
      ) {
        return "conflict";
      }
      st.aliases.set(key(t, aliasId), {
        canonicalId,
        createdAt: st.now(),
        createdBy: scope.subject,
      });
      // Requests by the alias id now reach the canonical: invalidate caches.
      const canon = st.projects.get(key(t, canonicalId));
      if (canon) canon.generation += 1;
      st.writeAudit(t, scope.subject, "alias.add", canonicalNs, {
        aliasId,
        canonicalId,
      });
      return "created";
    },
    async resolveAliases(scope, ids) {
      assertScope(scope);
      const out = new Map<string, string>();
      for (const id of ids) {
        const a = st.aliases.get(key(scope.tenantId, id));
        if (a) out.set(id, a.canonicalId);
      }
      return out;
    },
    async listAliases(scope) {
      assertScope(scope);
      const prefix = `${scope.tenantId}\u0000`;
      return [...st.aliases.entries()]
        .filter(([k]) => k.startsWith(prefix))
        .map(([k, a]) => ({
          aliasId: k.slice(prefix.length),
          canonicalId: a.canonicalId,
          createdAt: a.createdAt,
          createdBy: a.createdBy,
        }))
        .sort((a, b) => a.aliasId.localeCompare(b.aliasId));
    },
    async listAudit(scope, q) {
      assertScope(scope);
      return st.audit
        .filter(
          (e) =>
            e.tenantId === scope.tenantId &&
            (q.namespaces === "*" ||
              (e.namespace !== null && q.namespaces.has(e.namespace))),
        )
        .sort((a, b) => b.at - a.at || b.id - a.id)
        .slice(0, q.limit)
        .map((e) => ({
          id: e.id,
          at: e.at,
          actor: e.actor,
          action: e.action,
          target: structuredClone(e.target),
        }));
    },
  };
}
