/**
 * Read-only observation queries (Postgres): timeline, stats, candidate
 * lists for session context, and pending-embedding counts. Every query
 * filters project and D11 visibility explicitly, on top of RLS.
 */
import type { SQL } from "bun";
import type {
  ObservationIndex,
  StatsResponse,
} from "../../../protocol/index.js";
import type { Candidate, ProjectScope, TimelineOptions } from "../types.js";
import { CAND_COLS, toCandidate, toIndex, type CandRow } from "./rows.js";
import { num, pgArray, withScope } from "./tx.js";

export const VIS_O =
  "(o.visibility = 'team' OR o.author = current_setting('sentinal.subject', true))";
export const VALID_O =
  "((o.invalidated_at IS NULL OR o.invalidated_at > now()) AND o.superseded_by IS NULL)";

export async function timeline(
  sql: SQL,
  ps: ProjectScope,
  opts: TimelineOptions,
): Promise<ObservationIndex[]> {
  return withScope(sql, ps, async (tx) => {
    // Optional author filter: always the LAST parameter of each query.
    const by = (n: number) => (opts.author ? ` AND o.author = $${n}` : "");
    const withAuthor = (params: unknown[]) =>
      opts.author ? [...params, opts.author] : params;
    const base = `SELECT ${CAND_COLS} FROM observations o WHERE o.project_id = $1 AND ${VIS_O}`;
    if (opts.anchor === undefined) {
      const rows = (await tx.unsafe(
        `${base}${by(3)} ORDER BY o.created_at DESC, o.id DESC LIMIT $2`,
        withAuthor([ps.projectId, opts.before]),
      )) as CandRow[];
      return rows.reverse().map(toIndex);
    }
    const [anchor] = (await tx.unsafe(`${base} AND o.id = $2`, [
      ps.projectId,
      opts.anchor,
    ])) as CandRow[];
    if (!anchor) return [];
    const at = [ps.projectId, anchor.created_at, num(anchor.id)];
    const before = (await tx.unsafe(
      `${base}${by(5)} AND (o.created_at, o.id) < ($2, $3) ORDER BY o.created_at DESC, o.id DESC LIMIT $4`,
      withAuthor([...at, opts.before]),
    )) as CandRow[];
    const after = (await tx.unsafe(
      `${base}${by(5)} AND (o.created_at, o.id) > ($2, $3) ORDER BY o.created_at, o.id LIMIT $4`,
      withAuthor([...at, opts.after]),
    )) as CandRow[];
    return [...before.reverse(), anchor, ...after].map(toIndex);
  });
}

const PENDING = `SELECT count(*)::int AS n FROM embed_jobs j
  JOIN observations o ON o.id = j.observation_id
  WHERE o.project_id = $1 AND ${VIS_O}`;

export async function stats(
  sql: SQL,
  ps: ProjectScope,
): Promise<StatsResponse> {
  return withScope(sql, ps, async (tx) => {
    const rows = await tx.unsafe(
      `SELECT o.type, count(*)::int AS n FROM observations o
        WHERE o.project_id = $1 AND ${VIS_O} GROUP BY o.type`,
      [ps.projectId],
    );
    const byType: Record<string, number> = {};
    let total = 0;
    for (const r of rows as { type: string; n: number }[]) {
      byType[r.type] = r.n;
      total += r.n;
    }
    const [p] = await tx.unsafe(PENDING, [ps.projectId]);
    return { total, byType, pendingEmbeddings: p?.n ?? 0 };
  });
}

export async function pendingEmbeddings(
  sql: SQL,
  ps: ProjectScope,
): Promise<number> {
  return withScope(sql, ps, async (tx) => {
    const [p] = await tx.unsafe(PENDING, [ps.projectId]);
    return p?.n ?? 0;
  });
}

export async function candidateList(
  sql: SQL,
  ps: ProjectScope,
  kind: "recent" | "core" | "entity",
  n: number,
  keys: readonly string[] = [],
): Promise<Candidate[]> {
  if (kind === "entity" && keys.length === 0) return [];
  return withScope(sql, ps, async (tx) => {
    const filter =
      kind === "core"
        ? `AND o.shared AND ${VALID_O}`
        : kind === "entity"
          ? `AND o.id IN (SELECT e.observation_id FROM observation_entities e
               WHERE e.project_id = $1 AND e.key = ANY($3::text[]))`
          : "";
    const params: unknown[] = [ps.projectId, n];
    if (kind === "entity") params.push(pgArray(sql, keys, "TEXT"));
    const rows = (await tx.unsafe(
      `SELECT ${CAND_COLS}, ${kind === "entity"} AS entity_match
         FROM observations o
        WHERE o.project_id = $1 AND ${VIS_O} ${filter}
        ORDER BY o.created_at DESC, o.id DESC LIMIT $2`,
      params,
    )) as CandRow[];
    return rows.map(toCandidate);
  });
}
