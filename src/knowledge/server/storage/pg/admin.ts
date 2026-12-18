/**
 * `AdminStorage` over Postgres (Phase 4): namespaces, rules, assignment
 * moves, one-hop aliases and the append-only audit log. Every mutation
 * writes its `audit_log` row in the same transaction, with the scope's
 * subject as the actor. Tenant isolation is RLS (V2 tables are FORCE RLS).
 */
import type { SQL } from "bun";
import type {
  AliasInfo,
  AssignmentInfo,
  AuditEntry,
  NamespaceInfo,
  NamespaceRules,
} from "../../../protocol/server-admin.js";
import type { AuditQuery, MoveResult, StoredRules } from "../server-types.js";
import type { Scope } from "../types.js";
import { writeAudit } from "./audit.js";
import { bumpProject } from "./projects.js";
import { json } from "./rows.js";
import { ms, num, pgArray, withScope } from "./tx.js";

const DEFAULT_NS = "default";

interface RulesRow {
  namespace: string;
  project_ids: string[];
  origins: string[];
  auto_promote_threshold: number | null;
}

const toRules = (r: RulesRow): StoredRules => ({
  projectIds: [...r.project_ids],
  origins: [...r.origins],
  autoPromoteThreshold:
    r.auto_promote_threshold === null ? null : num(r.auto_promote_threshold),
});

export async function createNamespace(
  sql: SQL,
  scope: Scope,
  name: string,
): Promise<"created" | "exists"> {
  return withScope(sql, scope, async (tx) => {
    const r =
      await tx`INSERT INTO namespaces (tenant_id, name) VALUES (${scope.tenantId}, ${name})
      ON CONFLICT DO NOTHING RETURNING name`;
    if (r.length === 0) return "exists";
    await writeAudit(tx, scope, "namespace.create", name);
    return "created";
  });
}

export async function deleteNamespace(
  sql: SQL,
  scope: Scope,
  name: string,
): Promise<"deleted" | "not_found" | "not_empty" | "protected"> {
  return withScope(sql, scope, async (tx) => {
    const [ns] =
      await tx`SELECT name FROM namespaces WHERE name = ${name} FOR UPDATE`;
    if (!ns) return "not_found";
    if (name === DEFAULT_NS) return "protected";
    const [used] =
      await tx`SELECT 1 AS x FROM project_assignments WHERE namespace = ${name} LIMIT 1`;
    if (used) return "not_empty";
    await tx`DELETE FROM namespaces WHERE name = ${name}`;
    await writeAudit(tx, scope, "namespace.delete", name);
    return "deleted";
  });
}

export async function namespaceInfo(
  sql: SQL,
  scope: Scope,
): Promise<NamespaceInfo[]> {
  return withScope(sql, scope, async (tx) => {
    const rows = await tx`SELECT n.name,
        (SELECT count(*) FROM project_assignments a WHERE a.namespace = n.name)::int AS projects,
        r.project_ids, r.origins, r.auto_promote_threshold
      FROM namespaces n LEFT JOIN namespace_rules r ON r.namespace = n.name
      ORDER BY n.name`;
    return rows.map(
      (r: RulesRow & { name: string; projects: number }): NamespaceInfo => ({
        name: r.name,
        projects: num(r.projects),
        ...(r.project_ids ? { rules: toRules(r) } : {}),
      }),
    );
  });
}

export async function getRules(
  sql: SQL,
  scope: Scope,
): Promise<Map<string, StoredRules>> {
  return withScope(sql, scope, async (tx) => {
    const rows =
      await tx`SELECT namespace, project_ids, origins, auto_promote_threshold FROM namespace_rules`;
    return new Map(rows.map((r: RulesRow) => [r.namespace, toRules(r)]));
  });
}

export async function setRules(
  sql: SQL,
  scope: Scope,
  namespace: string,
  rules: NamespaceRules,
): Promise<"ok" | "not_found"> {
  return withScope(sql, scope, async (tx) => {
    const [ns] =
      await tx`SELECT 1 AS x FROM namespaces WHERE name = ${namespace}`;
    if (!ns) return "not_found";
    const pids = rules.projectIds ?? [];
    const origins = rules.origins ?? [];
    const threshold = rules.autoPromoteThreshold ?? null;
    await tx`INSERT INTO namespace_rules
        (tenant_id, namespace, project_ids, origins, auto_promote_threshold, updated_by)
      VALUES (${scope.tenantId}, ${namespace}, ${pgArray(sql, pids, "TEXT")},
              ${pgArray(sql, origins, "TEXT")}, ${threshold}, ${scope.subject})
      ON CONFLICT (tenant_id, namespace) DO UPDATE SET
        project_ids = EXCLUDED.project_ids, origins = EXCLUDED.origins,
        auto_promote_threshold = EXCLUDED.auto_promote_threshold,
        updated_by = EXCLUDED.updated_by, updated_at = now()`;
    await writeAudit(tx, scope, "namespace.rules", namespace, {
      projectIds: pids.length,
      origins,
      autoPromoteThreshold: threshold,
    });
    return "ok";
  });
}

export async function listAssignments(
  sql: SQL,
  scope: Scope,
  namespace: string,
): Promise<AssignmentInfo[]> {
  return withScope(sql, scope, async (tx) => {
    const rows = await tx`SELECT a.project_id, a.namespace, p.display_name,
        a.assigned_at, a.assigned_by
      FROM project_assignments a
      LEFT JOIN projects p ON p.project_id = a.project_id
      WHERE a.namespace = ${namespace} ORDER BY a.project_id`;
    return rows.map(
      (r: {
        project_id: string;
        namespace: string;
        display_name: string | null;
        assigned_at: Date;
        assigned_by: string;
      }) => ({
        projectId: r.project_id,
        namespace: r.namespace,
        displayName: r.display_name,
        assignedAt: ms(r.assigned_at) ?? 0,
        assignedBy: r.assigned_by,
      }),
    );
  });
}

export async function moveProject(
  sql: SQL,
  scope: Scope,
  projectId: string,
  to: string,
): Promise<MoveResult> {
  return withScope(sql, scope, async (tx) => {
    const [cur] =
      await tx`SELECT namespace FROM project_assignments WHERE project_id = ${projectId} FOR UPDATE`;
    if (!cur) return { status: "not_found" };
    const [ns] = await tx`SELECT 1 AS x FROM namespaces WHERE name = ${to}`;
    if (!ns) return { status: "no_namespace" };
    const from = cur.namespace as string;
    if (from === to) return { status: "unchanged", from };
    await tx`UPDATE project_assignments SET namespace = ${to} WHERE project_id = ${projectId}`;
    await bumpProject(tx, projectId, 0);
    await writeAudit(tx, scope, "project.move", to, { projectId, from });
    return { status: "moved", from };
  });
}

export async function addAlias(
  sql: SQL,
  scope: Scope,
  aliasId: string,
  canonicalId: string,
): Promise<"created" | "exists" | "conflict"> {
  return withScope(sql, scope, async (tx) => {
    // Serialize alias writes per tenant so two concurrent adds cannot chain.
    await tx`SELECT pg_advisory_xact_lock(hashtext(${"alias:" + scope.tenantId}))`;
    const [existing] =
      await tx`SELECT canonical_id FROM project_aliases WHERE alias_id = ${aliasId}`;
    if (existing) {
      return existing.canonical_id === canonicalId ? "exists" : "conflict";
    }
    const [blocked] = await tx`SELECT
        EXISTS (SELECT 1 FROM project_assignments WHERE project_id = ${aliasId})
        OR EXISTS (SELECT 1 FROM projects WHERE project_id = ${aliasId})
        OR EXISTS (SELECT 1 FROM project_aliases WHERE canonical_id = ${aliasId})
        OR EXISTS (SELECT 1 FROM project_aliases WHERE alias_id = ${canonicalId}) AS b`;
    const [canon] =
      await tx`SELECT namespace FROM project_assignments WHERE project_id = ${canonicalId}`;
    if (blocked!.b || !canon) return "conflict";
    await tx`INSERT INTO project_aliases (tenant_id, alias_id, canonical_id, created_by)
      VALUES (${scope.tenantId}, ${aliasId}, ${canonicalId}, ${scope.subject})`;
    // Requests by the alias id now reach the canonical: invalidate caches.
    await bumpProject(tx, canonicalId, 0);
    await writeAudit(tx, scope, "alias.add", canon.namespace, {
      aliasId,
      canonicalId,
    });
    return "created";
  });
}

export async function resolveAliases(
  sql: SQL,
  scope: Scope,
  ids: readonly string[],
): Promise<Map<string, string>> {
  if (ids.length === 0) return new Map();
  return withScope(sql, scope, async (tx) => {
    const rows =
      await tx`SELECT alias_id, canonical_id FROM project_aliases WHERE alias_id = ANY(${pgArray(sql, ids, "TEXT")})`;
    return new Map(
      rows.map((r: { alias_id: string; canonical_id: string }) => [
        r.alias_id,
        r.canonical_id,
      ]),
    );
  });
}

export async function listAliases(
  sql: SQL,
  scope: Scope,
): Promise<AliasInfo[]> {
  return withScope(sql, scope, async (tx) => {
    const rows =
      await tx`SELECT alias_id, canonical_id, created_at, created_by FROM project_aliases ORDER BY alias_id`;
    return rows.map(
      (r: {
        alias_id: string;
        canonical_id: string;
        created_at: Date;
        created_by: string;
      }) => ({
        aliasId: r.alias_id,
        canonicalId: r.canonical_id,
        createdAt: ms(r.created_at) ?? 0,
        createdBy: r.created_by,
      }),
    );
  });
}

export async function listAudit(
  sql: SQL,
  scope: Scope,
  q: AuditQuery,
): Promise<AuditEntry[]> {
  return withScope(sql, scope, async (tx) => {
    const rows =
      q.namespaces === "*"
        ? await tx`SELECT id, at, actor, action, target FROM audit_log
            ORDER BY at DESC, id DESC LIMIT ${q.limit}`
        : await tx`SELECT id, at, actor, action, target FROM audit_log
            WHERE namespace = ANY(${pgArray(sql, [...q.namespaces], "TEXT")})
            ORDER BY at DESC, id DESC LIMIT ${q.limit}`;
    return rows.map(
      (r: {
        id: string;
        at: Date;
        actor: string;
        action: string;
        target: Record<string, unknown>;
      }) => ({
        id: num(r.id),
        at: ms(r.at) ?? 0,
        actor: r.actor,
        action: r.action,
        target: json(r.target, {}),
      }),
    );
  });
}
