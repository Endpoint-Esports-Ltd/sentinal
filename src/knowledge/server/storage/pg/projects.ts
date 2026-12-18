/**
 * Tenants, namespaces, assignments and per-project counters (Postgres).
 * `project_assignments` is the sole authority for a project's namespace (D9).
 */
import type { SQL } from "bun";
import type { AssignResult, ProjectScope, Scope } from "../types.js";
import { writeAudit } from "./audit.js";
import { num, pgArray, withScope, type Tx } from "./tx.js";

export async function ensureTenant(sql: SQL, scope: Scope): Promise<void> {
  await withScope(sql, scope, async (tx) => {
    await tx`INSERT INTO tenants (id) VALUES (${scope.tenantId}) ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO namespaces (tenant_id, name) VALUES (${scope.tenantId}, 'default') ON CONFLICT DO NOTHING`;
  });
}

export async function listNamespaces(
  sql: SQL,
  scope: Scope,
): Promise<string[]> {
  return withScope(sql, scope, async (tx) => {
    const rows = await tx`SELECT name FROM namespaces ORDER BY name`;
    return rows.map((r: { name: string }) => r.name);
  });
}

export async function getAssignments(
  sql: SQL,
  scope: Scope,
  projectIds: readonly string[],
): Promise<Map<string, string>> {
  if (projectIds.length === 0) return new Map();
  return withScope(sql, scope, async (tx) => {
    const rows =
      await tx`SELECT project_id, namespace FROM project_assignments WHERE project_id = ANY(${pgArray(sql, projectIds, "TEXT")})`;
    return new Map(
      rows.map((r: { project_id: string; namespace: string }) => [
        r.project_id,
        r.namespace,
      ]),
    );
  });
}

/** Upsert the project row (inside an existing scoped transaction). */
export async function upsertProject(
  tx: Tx,
  tenantId: string,
  projectId: string,
  displayName?: string,
): Promise<void> {
  await tx`INSERT INTO projects (tenant_id, project_id, display_name)
    VALUES (${tenantId}, ${projectId}, ${displayName ?? null})
    ON CONFLICT (tenant_id, project_id) DO UPDATE
      SET display_name = COALESCE(projects.display_name, EXCLUDED.display_name)`;
}

export async function assign(
  sql: SQL,
  scope: Scope,
  projectId: string,
  namespace: string,
  displayName?: string,
): Promise<AssignResult> {
  return withScope(sql, scope, async (tx) => {
    const [current] =
      await tx`SELECT namespace FROM project_assignments WHERE project_id = ${projectId}`;
    if (current) return { status: "already", namespace: current.namespace };
    const [ns] =
      await tx`SELECT 1 AS ok FROM namespaces WHERE name = ${namespace}`;
    if (!ns) throw new Error(`namespace ${namespace} does not exist`);
    await upsertProject(tx, scope.tenantId, projectId, displayName);
    const inserted =
      await tx`INSERT INTO project_assignments (tenant_id, project_id, namespace, assigned_by)
      VALUES (${scope.tenantId}, ${projectId}, ${namespace}, ${scope.subject})
      ON CONFLICT DO NOTHING RETURNING namespace`;
    if (inserted.length > 0) {
      await writeAudit(tx, scope, "project.assign", namespace, { projectId });
      return { status: "assigned", namespace };
    }
    const [winner] =
      await tx`SELECT namespace FROM project_assignments WHERE project_id = ${projectId}`;
    return { status: "already", namespace: winner!.namespace };
  });
}

export async function projectCounter(
  sql: SQL,
  ps: ProjectScope,
  column: "generation" | "row_count",
): Promise<number> {
  return withScope(sql, ps, async (tx) => {
    const [r] =
      column === "generation"
        ? await tx`SELECT generation AS v FROM projects WHERE project_id = ${ps.projectId}`
        : await tx`SELECT row_count AS v FROM projects WHERE project_id = ${ps.projectId}`;
    return r ? num(r.v) : 0;
  });
}

/** Bump generation (and optionally row_count) inside a write transaction. */
export async function bumpProject(
  tx: Tx,
  projectId: string,
  rowDelta: number,
): Promise<void> {
  await tx`UPDATE projects SET generation = generation + 1, row_count = row_count + ${rowDelta}
    WHERE project_id = ${projectId}`;
}
