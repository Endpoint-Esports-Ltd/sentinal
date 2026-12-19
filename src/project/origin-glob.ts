/**
 * Origin glob matching for D9 auto-assignment rules and D10 server
 * `match.origins` (docs/plans/2026-12-18-distributed-knowledge-server.md).
 *
 * Matches a pattern such as `github.com/endpoint-esports-ltd/*` against a
 * project's `displayName` (the normalized origin, see portable-id-normalize.ts):
 *
 *   - `**` as a whole segment matches zero or more segments (any depth);
 *   - `*` as a whole segment matches exactly one segment;
 *   - `*` inside a segment (`sentinal-*`) matches any characters except `/`;
 *   - everything else is literal (`?`, `[`, `.` included);
 *   - case-insensitive; a trailing `/` on either side is ignored.
 *
 * The displayName is only a hint — the project id is the authority (D6).
 *
 * Implemented as a memoized segment-wise match (O(pattern × name)), never a
 * whole-pattern regex, so a user-supplied pattern cannot cause catastrophic
 * backtracking. Pure; never throws.
 */

function segments(s: string): string[] {
  return s.trim().toLowerCase().replace(/\/+$/, "").split("/");
}

const REGEX_SPECIAL = /[.+?^${}()|[\]\\]/g;

/** One pattern segment against one name segment. */
function segmentMatches(pattern: string, name: string): boolean {
  if (pattern === "*") return name.length > 0;
  if (!pattern.includes("*")) return pattern === name;
  // `*` inside a segment: a bounded regex over a single segment ([^/] implied —
  // the name segment never contains `/`). Collapse runs of `*` first.
  const source = pattern
    .replace(/\*+/g, "*")
    .split("*")
    .map((part) => part.replace(REGEX_SPECIAL, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(name);
}

/**
 * Whether `displayName` matches the origin glob `pattern`. `false` for an empty
 * pattern or a missing/empty displayName.
 */
export function matchOriginGlob(
  pattern: string,
  displayName: string | null | undefined,
): boolean {
  if (typeof pattern !== "string" || pattern.trim() === "") return false;
  if (typeof displayName !== "string" || displayName.trim() === "") {
    return false;
  }
  const pat = segments(pattern);
  const name = segments(displayName);
  const memo = new Map<number, boolean>();

  const match = (i: number, j: number): boolean => {
    const key = i * (name.length + 1) + j;
    const hit = memo.get(key);
    if (hit !== undefined) return hit;
    let result: boolean;
    if (i === pat.length) {
      result = j === name.length;
    } else if (pat[i] === "**") {
      // zero segments, or consume one and stay on `**`
      result = match(i + 1, j) || (j < name.length && match(i, j + 1));
    } else {
      result =
        j < name.length &&
        segmentMatches(pat[i], name[j]) &&
        match(i + 1, j + 1);
    }
    memo.set(key, result);
    return result;
  };

  return match(0, 0);
}
