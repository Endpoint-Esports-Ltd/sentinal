/**
 * Session-start context for eval adapters, built with the retrieval core's
 * `buildSessionContext` exactly as the sidecar/server will: recent items +
 * hybrid hits on the git-derived query + entity (changed-file) matches,
 * fused, optionally diversified, packed to a budget.
 *
 * `core` (pinned items) is left empty: it does not depend on the session,
 * so it would cost every adapter the same budget and measure nothing.
 */

import { buildSessionContext } from "../../../src/retrieval/session-context.js";
import type { ContextItem } from "../../../src/retrieval/session-context.js";
import type {
  EvalObservation,
  ObservationId,
  SessionContextResult,
  SessionStartCase,
  SessionStartContext,
} from "../types.js";

export const RECENT_N = 10;
export const HYBRID_N = 20;
export const ENTITY_N = 20;

export function contextQuery(c: SessionStartContext): string {
  return [
    c.branch.replace(/[/_-]+/g, " ").trim(),
    c.plan,
    c.task,
    c.lastPrompt,
    ...c.changedFiles,
  ]
    .filter(Boolean)
    .join(" ");
}

const normPath = (p: string) => p.replace(/\\/g, "/").replace(/^\.\//, "");

export async function evalSessionContext(opts: {
  observations: readonly EvalObservation[];
  case: SessionStartCase;
  budget: number;
  diversify: boolean;
  search: (query: string, k: number) => Promise<ObservationId[]>;
  vectors?: ReadonlyMap<ObservationId, Float32Array>;
}): Promise<SessionContextResult> {
  const { case: c } = opts;
  const visible = opts.observations.filter((o) => o.timestamp < c.now);
  const byId = new Map(visible.map((o) => [o.id, o]));
  const item = (o: EvalObservation): ContextItem => ({
    id: o.id,
    type: o.type,
    title: o.title,
    timestamp: o.timestamp,
  });
  const newestFirst = [...visible].sort((a, b) => b.timestamp - a.timestamp);

  const changed = new Set(c.context.changedFiles.map(normPath));
  const hybridIds = await opts.search(contextQuery(c.context), HYBRID_N * 3);
  const lists = {
    core: [],
    recent: newestFirst.slice(0, RECENT_N).map(item),
    hybrid: hybridIds
      .map((id) => byId.get(id))
      .filter((o): o is EvalObservation => o !== undefined)
      .slice(0, HYBRID_N)
      .map(item),
    entityHits: newestFirst
      .filter((o) => o.filePaths.some((f) => changed.has(normPath(f))))
      .slice(0, ENTITY_N)
      .map(item),
  };
  const ctx = buildSessionContext(lists, {
    budgetTokens: opts.budget,
    diversify: opts.diversify,
    vectors: opts.vectors,
    now: c.now,
  });
  return { ids: ctx.items.map((i) => i.id), tokens: ctx.usedTokens };
}
