/**
 * Deterministic supersession rule (master plan "Validity and citations").
 *
 * A newer observation supersedes an older one when they have the same type,
 * share at least one file path, and have near-duplicate titles (token
 * Jaccard ≥ 0.85 after lowercasing and masking numbers). Observations are
 * add-only: the caller sets `superseded_by` on the older row; nothing is
 * deleted by inference. Explicit `memory_update` is the other path.
 */

export interface SupersessionCandidate {
  id: number | string;
  type: string;
  title: string;
  filePaths?: readonly string[];
  timestamp: number;
}

export const DEFAULT_TITLE_THRESHOLD = 0.85;

function titleTokens(title: string): Set<string> {
  return new Set(
    title
      .toLowerCase()
      .replace(/\d+/g, "#")
      .split(/[^a-z#]+/)
      .filter(Boolean),
  );
}

/** Token Jaccard of two titles (0 when both are empty). */
export function titleSimilarity(a: string, b: string): number {
  const ta = titleTokens(a);
  const tb = titleTokens(b);
  if (ta.size === 0 && tb.size === 0) return 0;
  let inter = 0;
  for (const t of ta) if (tb.has(t)) inter++;
  return inter / (ta.size + tb.size - inter);
}

const normPath = (p: string) => p.replace(/\\/g, "/");

/** True when `newer` supersedes `older` under the deterministic rule. */
export function supersedes(
  newer: SupersessionCandidate,
  older: SupersessionCandidate,
  opts: { threshold?: number } = {},
): boolean {
  if (newer.id === older.id) return false;
  if (newer.type !== older.type) return false;
  if (newer.timestamp <= older.timestamp) return false;
  const files = new Set((older.filePaths ?? []).map(normPath));
  if (!(newer.filePaths ?? []).some((f) => files.has(normPath(f)))) {
    return false;
  }
  return (
    titleSimilarity(newer.title, older.title) >=
    (opts.threshold ?? DEFAULT_TITLE_THRESHOLD)
  );
}

/** Ids of `candidates` that `newer` supersedes, in input order. */
export function findSuperseded(
  newer: SupersessionCandidate,
  candidates: readonly SupersessionCandidate[],
  opts: { threshold?: number } = {},
): (number | string)[] {
  return candidates.filter((c) => supersedes(newer, c, opts)).map((c) => c.id);
}
