/**
 * In-memory `TeamStorage` (Phase 4, D11) over the fake's shared state:
 * share, promote (manual and use-time auto), dedupe authors, maintenance
 * and the private-row purge. Same semantics as storage/pg/team.ts,
 * pg/maintenance.ts and pg/purge.ts (all pass `runTeamContract`).
 */
import type { MaintainResponse } from "../../protocol/server-admin.js";
import {
  DECAY_PERIOD_MS,
  DECAY_RATES,
  DEFAULT_PRUNE_THRESHOLD,
  MIN_QUALITY,
  qualityBucket,
} from "./maintenance-rules.js";
import { key, type MemoryState, type Row } from "./memory-state.js";
import type { TeamStorage } from "./server-types.js";
import { assertProjectScope, type ProjectScope } from "./types.js";

function promoteRow(
  st: MemoryState,
  ps: ProjectScope,
  r: Row,
  auto: boolean,
): void {
  r.visibility = "team";
  st.project(ps).generation += 1;
  st.writeAudit(ps.tenantId, ps.subject, "observation.promote", ps.namespace, {
    projectId: ps.projectId,
    id: r.id,
    auto,
  });
}

/**
 * Use-time auto-promotion: only on the AUTHOR's own use of their private
 * row, and only when the namespace set a threshold. Called from the
 * author-scoped use-tracking read (`getObservations`) and nowhere else.
 */
export function autoPromote(st: MemoryState, ps: ProjectScope, r: Row): void {
  if (r.visibility !== "private" || r.author !== ps.subject) return;
  const t = st.rules.get(key(ps.tenantId, ps.namespace))?.autoPromoteThreshold;
  if (t && r.useCount >= t) promoteRow(st, ps, r, true);
}

export function teamMethods(st: MemoryState): TeamStorage {
  const row = (ps: ProjectScope, id: number) => {
    const r = st.rows.get(id);
    return r && st.visible(r, ps) ? r : undefined;
  };
  return {
    async setShared(ps, id, shared) {
      assertProjectScope(ps);
      const r = row(ps, id);
      if (!r) return "not_found";
      if (r.shared === shared) return "unchanged";
      r.shared = shared;
      st.project(ps).generation += 1;
      return "updated";
    },
    async promote(ps, id) {
      assertProjectScope(ps);
      const r = row(ps, id);
      if (!r) return "not_found";
      if (r.author !== ps.subject) return "forbidden";
      if (r.visibility === "team") return "unchanged";
      promoteRow(st, ps, r, false);
      return "updated";
    },
    async observationAuthors(ps, id) {
      assertProjectScope(ps);
      const r = row(ps, id);
      return r ? [r.author, ...r.authors] : null;
    },
    async maintain(ps, req) {
      assertProjectScope(ps);
      const dryRun = req.dryRun ?? false;
      const vis = st.visibleRows(ps);
      const out: MaintainResponse = { action: req.action, dryRun };
      if (req.action === "stats") {
        const buckets: Record<string, number> = {};
        const byType: Record<string, number> = {};
        for (const r of vis) {
          const b = qualityBucket(r.qualityScore);
          buckets[b] = (buckets[b] ?? 0) + 1;
          byType[r.type] = (byType[r.type] ?? 0) + 1;
        }
        return { ...out, stats: { total: vis.length, buckets, byType } };
      }
      const now = st.now();
      let affected = 0;
      if (req.action === "decay") {
        for (const r of vis) {
          const rate = DECAY_RATES[r.type];
          if (rate === undefined) continue;
          const decayed = Math.max(
            MIN_QUALITY,
            Math.pow(rate, (now - r.timestamp) / DECAY_PERIOD_MS),
          );
          const next = Math.min(r.qualityScore, decayed);
          if (Math.abs(next - r.qualityScore) <= 0.001) continue;
          affected++;
          if (!dryRun) r.qualityScore = next;
        }
      } else {
        const threshold = req.threshold ?? DEFAULT_PRUNE_THRESHOLD;
        for (const r of vis) {
          if (r.shared || r.qualityScore >= threshold) continue;
          affected++;
          if (!dryRun) {
            st.rows.delete(r.id);
            st.vectors.delete(r.id);
            st.jobs.delete(r.id);
            st.project(ps).rowCount -= 1;
          }
        }
      }
      if (affected > 0 && !dryRun) {
        st.project(ps).generation += 1;
        st.writeAudit(
          ps.tenantId,
          ps.subject,
          `maintain.${req.action}`,
          ps.namespace,
          { projectId: ps.projectId, affected },
        );
      }
      return { ...out, affected };
    },
    async purgePrivate(ps, req) {
      assertProjectScope(ps);
      const ids = req.ids ? new Set(req.ids) : null;
      let count = 0;
      for (const r of [...st.rows.values()]) {
        if (
          r.tenantId !== ps.tenantId ||
          r.projectId !== ps.projectId ||
          r.visibility !== "private" ||
          (ids && !ids.has(r.id)) ||
          (req.author !== undefined && r.author !== req.author) ||
          (req.before !== undefined && r.timestamp >= req.before)
        ) {
          continue;
        }
        st.rows.delete(r.id);
        st.vectors.delete(r.id);
        st.jobs.delete(r.id);
        count++;
      }
      if (count > 0) {
        const p = st.project(ps);
        p.generation += 1;
        p.rowCount -= count;
        st.writeAudit(
          ps.tenantId,
          ps.subject,
          "observation.purge",
          ps.namespace,
          { projectId: ps.projectId, count },
        );
      }
      return count;
    },
  };
}
