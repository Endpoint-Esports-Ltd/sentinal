/**
 * D11 team mutations over Postgres (Phase 4): the curated `shared` flag,
 * private → team promotion (manual, and use-time auto-promotion), and the
 * dedupe `authors` list. Everything runs under `withScope` as the caller,
 * so RLS limits it to rows the caller can see; promotion additionally
 * requires `author = subject` in its UPDATE.
 */
import type { SQL } from "bun";
import type { TeamMutation } from "../server-types.js";
import type { ProjectScope } from "../types.js";
import { writeAudit } from "./audit.js";
import { bumpProject } from "./projects.js";
import { num, pgArray, withScope, type Tx } from "./tx.js";

/** Flip a promoted row's denormalized visibility on vectors and entities. */
async function promoteChildren(tx: Tx, id: number): Promise<void> {
  await tx`UPDATE observation_vectors SET visibility = 'team' WHERE observation_id = ${id}`;
  await tx`UPDATE observation_entities SET visibility = 'team' WHERE observation_id = ${id}`;
}

async function auditPromote(
  tx: Tx,
  ps: ProjectScope,
  id: number,
  auto: boolean,
): Promise<void> {
  await writeAudit(tx, ps, "observation.promote", ps.namespace, {
    projectId: ps.projectId,
    id,
    auto,
  });
}

export async function setShared(
  sql: SQL,
  ps: ProjectScope,
  id: number,
  shared: boolean,
): Promise<TeamMutation> {
  return withScope(sql, ps, async (tx) => {
    const [cur] =
      await tx`SELECT shared FROM observations WHERE id = ${id} AND project_id = ${ps.projectId} FOR UPDATE`;
    if (!cur) return "not_found";
    if (cur.shared === shared) return "unchanged";
    await tx`UPDATE observations SET shared = ${shared} WHERE id = ${id}`;
    await bumpProject(tx, ps.projectId, 0);
    return "updated";
  });
}

export async function promote(
  sql: SQL,
  ps: ProjectScope,
  id: number,
): Promise<TeamMutation | "forbidden"> {
  return withScope(sql, ps, async (tx) => {
    const [cur] =
      await tx`SELECT author, visibility FROM observations WHERE id = ${id} AND project_id = ${ps.projectId} FOR UPDATE`;
    if (!cur) return "not_found";
    if (cur.author !== ps.subject) return "forbidden";
    if (cur.visibility === "team") return "unchanged";
    await tx`UPDATE observations SET visibility = 'team' WHERE id = ${id} AND author = ${ps.subject}`;
    await promoteChildren(tx, id);
    await auditPromote(tx, ps, id, false);
    await bumpProject(tx, ps.projectId, 0);
    return "updated";
  });
}

/**
 * Use-time auto-promotion, inside the author-scoped `getObservations
 * (markUsed)` transaction: the caller's own private rows among `ids` whose
 * `use_count` reached the namespace's threshold become team. Nothing else
 * may call this (grep guard).
 */
export async function autoPromoteUsed(
  tx: Tx,
  sql: SQL,
  ps: ProjectScope,
  ids: readonly number[],
): Promise<void> {
  const promoted = await tx`UPDATE observations o SET visibility = 'team'
    FROM namespace_rules r
    WHERE r.namespace = ${ps.namespace} AND r.auto_promote_threshold IS NOT NULL
      AND o.use_count >= r.auto_promote_threshold
      AND o.id = ANY(${pgArray(sql, ids, "BIGINT")}) AND o.project_id = ${ps.projectId}
      AND o.visibility = 'private' AND o.author = ${ps.subject}
    RETURNING o.id`;
  for (const r of promoted) {
    await promoteChildren(tx, num(r.id));
    await auditPromote(tx, ps, num(r.id), true);
  }
  if (promoted.length > 0) await bumpProject(tx, ps.projectId, 0);
}

export async function observationAuthors(
  sql: SQL,
  ps: ProjectScope,
  id: number,
): Promise<string[] | null> {
  return withScope(sql, ps, async (tx) => {
    const [r] =
      await tx`SELECT author, authors FROM observations WHERE id = ${id} AND project_id = ${ps.projectId}`;
    return r ? [r.author as string, ...(r.authors as string[])] : null;
  });
}
