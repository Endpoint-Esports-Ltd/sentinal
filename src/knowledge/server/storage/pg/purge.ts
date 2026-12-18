/**
 * D11 compliance purge over Postgres (Phase 4): delete a project's PRIVATE
 * rows of any author. The only caller of `withPurgeScope` (grep-guarded),
 * and delete-only: it never reads row content (the guard rejects any
 * title/content/metadata here). Vectors, entities and embed jobs go with
 * the rows through their `ON DELETE CASCADE` foreign keys. The route checks
 * admin first; this writes one audit entry with the count only.
 */
import type { SQL } from "bun";
import type { PurgeRequest } from "../../../protocol/server-admin.js";
import type { ProjectScope } from "../types.js";
import { writeAudit } from "./audit.js";
import { bumpProject } from "./projects.js";
import { pgArray, withPurgeScope } from "./tx.js";

export async function purgePrivate(
  sql: SQL,
  ps: ProjectScope,
  req: PurgeRequest,
): Promise<number> {
  return withPurgeScope(sql, ps, async (tx) => {
    const ids = req.ids ? pgArray(sql, req.ids, "BIGINT") : null;
    const before = req.before === undefined ? null : new Date(req.before);
    const gone = await tx`DELETE FROM observations
      WHERE visibility = 'private' AND project_id = ${ps.projectId}
        AND (${ids}::bigint[] IS NULL OR id = ANY(${ids}::bigint[]))
        AND (${req.author ?? null}::text IS NULL OR author = ${req.author ?? null})
        AND (${before}::timestamptz IS NULL OR created_at < ${before}::timestamptz)
      RETURNING id`;
    const count = gone.length;
    if (count > 0) {
      await bumpProject(tx, ps.projectId, -count);
      await writeAudit(tx, ps, "observation.purge", ps.namespace, {
        projectId: ps.projectId,
        count,
      });
    }
    return count;
  });
}
