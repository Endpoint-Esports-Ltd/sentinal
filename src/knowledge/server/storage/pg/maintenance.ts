/**
 * Project maintenance over Postgres (Phase 4): decay, prune and stats —
 * the server's `memory_maintain`. Runs under `withScope` as the admin, so
 * only rows the admin can see (team + their own private) are decayed or
 * pruned; other authors' private rows are only ever removed by the purge.
 * Decay/prune bump the generation and are audit-logged with counts.
 */
import type { SQL } from "bun";
import type {
  MaintainRequest,
  MaintainResponse,
} from "../../../protocol/server-admin.js";
import {
  DECAY_PERIOD_MS,
  DECAY_RATES,
  DEFAULT_PRUNE_THRESHOLD,
  MIN_QUALITY,
  qualityBucket,
} from "../maintenance-rules.js";
import type { ProjectScope } from "../types.js";
import { writeAudit } from "./audit.js";
import { bumpProject } from "./projects.js";
import { num, withScope, type Tx } from "./tx.js";

const VIS =
  "(o.visibility = 'team' OR o.author = current_setting('sentinal.subject', true))";

/** `(VALUES ('decision', 0.95), …)` — constants, not user input. */
const RATES_SQL = `(VALUES ${Object.entries(DECAY_RATES)
  .map(([t, r]) => `('${t}', ${r}::float8)`)
  .join(", ")}) AS rates(type, rate)`;

/** The decayed score of `o` at `$2` (a timestamptz), never above the current one. */
const DECAYED = `LEAST(o.quality_score, GREATEST(${MIN_QUALITY},
  power(rates.rate, (extract(epoch FROM ($2::timestamptz - o.created_at)) * 1000) / ${DECAY_PERIOD_MS})))`;

async function stats(tx: Tx, ps: ProjectScope): Promise<MaintainResponse> {
  const rows = (await tx.unsafe(
    `SELECT o.type, o.quality_score FROM observations o WHERE o.project_id = $1 AND ${VIS}`,
    [ps.projectId],
  )) as { type: string; quality_score: number }[];
  const buckets: Record<string, number> = {};
  const byType: Record<string, number> = {};
  for (const r of rows) {
    const b = qualityBucket(Number(r.quality_score));
    buckets[b] = (buckets[b] ?? 0) + 1;
    byType[r.type] = (byType[r.type] ?? 0) + 1;
  }
  return {
    action: "stats",
    dryRun: false,
    stats: { total: rows.length, buckets, byType },
  };
}

async function decay(
  tx: Tx,
  ps: ProjectScope,
  dryRun: boolean,
  now: Date,
): Promise<number> {
  const where = `o.project_id = $1 AND ${VIS} AND rates.type = o.type
    AND abs(${DECAYED} - o.quality_score) > 0.001`;
  if (dryRun) {
    const [r] = await tx.unsafe(
      `SELECT count(*)::int AS n FROM observations o, ${RATES_SQL} WHERE ${where}`,
      [ps.projectId, now],
    );
    return num(r.n);
  }
  const rows = await tx.unsafe(
    `UPDATE observations o SET quality_score = ${DECAYED}
      FROM ${RATES_SQL} WHERE ${where} RETURNING o.id`,
    [ps.projectId, now],
  );
  return rows.length;
}

async function prune(
  tx: Tx,
  ps: ProjectScope,
  dryRun: boolean,
  threshold: number,
): Promise<number> {
  const where = `o.project_id = $1 AND ${VIS} AND NOT o.shared AND o.quality_score < $2`;
  if (dryRun) {
    const [r] = await tx.unsafe(
      `SELECT count(*)::int AS n FROM observations o WHERE ${where}`,
      [ps.projectId, threshold],
    );
    return num(r.n);
  }
  const rows = await tx.unsafe(
    `DELETE FROM observations o WHERE ${where} RETURNING o.id`,
    [ps.projectId, threshold],
  );
  return rows.length;
}

export async function maintain(
  sql: SQL,
  ps: ProjectScope,
  req: MaintainRequest,
  now: number = Date.now(),
): Promise<MaintainResponse> {
  return withScope(sql, ps, async (tx) => {
    if (req.action === "stats") return stats(tx, ps);
    const dryRun = req.dryRun ?? false;
    const threshold = req.threshold ?? DEFAULT_PRUNE_THRESHOLD;
    const affected =
      req.action === "decay"
        ? await decay(tx, ps, dryRun, new Date(now))
        : await prune(tx, ps, dryRun, threshold);
    if (!dryRun && affected > 0) {
      await bumpProject(
        tx,
        ps.projectId,
        req.action === "prune" ? -affected : 0,
      );
      await writeAudit(tx, ps, `maintain.${req.action}`, ps.namespace, {
        projectId: ps.projectId,
        affected,
        ...(req.action === "prune" ? { threshold } : {}),
      });
    }
    return { action: req.action, dryRun, affected };
  });
}
