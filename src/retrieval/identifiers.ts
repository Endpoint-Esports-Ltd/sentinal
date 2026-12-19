/**
 * Identifier-aware tokens for full-text search.
 *
 * The 2026-12-18 spike added an "identifier-split" FTS column (camelCase,
 * snake_case and path segments of title, content and file paths) and queried
 * it with OR over stop-worded terms. That fixed today's AND-of-quoted-terms
 * query, which returned nothing for 70–74% of natural-language queries.
 * The server builds a `tsvector` and the sidecar an FTS5 column from the
 * same `identifierTokens` output.
 */

/** Words dropped from natural-language queries (the spike's list). */
export const STOP_WORDS: ReadonlySet<string> = new Set(
  "a an the of to in on for and or is are was were be by with from at as it this that how what why when which who do does did not no can i my we our should after before into than then via using use vs".split(
    " ",
  ),
);

/** Candidate tokens: letters/digits joined by `_ . / -`, at least one letter. */
const TOKEN_RE = /[A-Za-z0-9_./\\-]*[A-Za-z][A-Za-z0-9_./\\-]*/g;

/** True when a token is an identifier worth splitting. */
function isIdentifier(token: string): boolean {
  return /[a-z][A-Z]|[A-Z]{2}[a-z]|[A-Za-z][0-9]|[_./\\-]/.test(token);
}

/** `fooBarBaz` → `foo Bar Baz`, `HTTPServer` → `HTTP Server`, `V3` stays. */
function splitCamel(token: string): string {
  return token
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z]{2,})([0-9])/g, "$1 $2");
}

/**
 * Identifier tokens of `text`: for each identifier (camelCase, snake_case,
 * kebab-case, dotted, path), the whole identifier lowercased followed by
 * its lowercased parts. Plain words yield nothing. Order-preserving, deduped.
 */
export function identifierTokens(text: string): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (t: string) => {
    if (t && !seen.has(t)) {
      seen.add(t);
      out.push(t);
    }
  };
  for (const raw of text.match(TOKEN_RE) ?? []) {
    const token = raw.replace(/^[./\\-]+|[./\\-]+$/g, "");
    if (!token || !isIdentifier(token)) continue;
    push(token.toLowerCase());
    for (const part of splitCamel(token).split(/[\s_./\\-]+/)) {
      push(part.toLowerCase());
    }
  }
  return out;
}

/** Lowercased, stop-worded, deduped terms of a natural-language query. */
export function queryTerms(query: string): string[] {
  const terms = query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((t) => t && !STOP_WORDS.has(t));
  return [...new Set(terms)];
}

/**
 * An FTS OR-query: the query's terms, then the parts of any identifiers in
 * it, each double-quoted (so FTS syntax characters are inert).
 */
export function ftsOrQuery(query: string): string {
  const terms = queryTerms(query);
  const parts = identifierTokens(query)
    .flatMap((t) => t.split(/[^a-z0-9]+/))
    .filter((t) => t && !STOP_WORDS.has(t));
  const all = [...new Set([...terms, ...parts])];
  return all.map((t) => `"${t}"`).join(" OR ");
}
