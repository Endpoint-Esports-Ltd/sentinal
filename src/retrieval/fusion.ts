/**
 * Per-query fusion weights for the hybrid's RRF.
 *
 * Keywords carry identifiers and error lines; vectors carry paraphrases
 * (spike 2026-12-18). With equal weights the hybrid lost identifier queries
 * to keyword-only search (private corpus B: .550 vs .746) and error lines
 * slightly (C: .869 vs .905). Phase 10 measured on the synthetic and the
 * private corpus: routing identifier-shaped and error-shaped queries to a
 * keyword-led fusion (keyword weight 50 — the keyword ranking leads, ties
 * and vector-only hits follow) beat keyword-only on every category of both
 * corpora, while prose queries keep plain RRF.
 *
 * Lists are ALWAYS fused in the fixed order `[vector, keyword, entity]`
 * (pass `[]` for a missing list), so a weight never shifts onto another list.
 */

export type FusionWeights = [vector: number, keyword: number, entity: number];

/** Keyword weight for identifier/error queries (≈ keyword-first). */
export const KEYWORD_LED_WEIGHT = 50;

/**
 * camelCase, snake_case, dotted names (`config.yaml`), paths, `A::b`,
 * `SomethingError`, errno-style codes (`ENOENT`).
 */
const IDENTIFIER_RE =
  /[a-z][A-Z]|[A-Za-z0-9]_[A-Za-z0-9]|[A-Za-z0-9]\.[A-Za-z]|\/|[A-Za-z]::|\w+Error\b|\bE[A-Z]{3,}\b/;

/** A leading `tool:` prefix or common error vocabulary. */
const ERROR_LINE_RE =
  /^\s*[\w.@/-]*:\s|\b(error|exception|cannot|can't|failed|failure|fatal|denied|refused|not found|no such|unexpected|undefined|traceback|timed out|panic)\b/i;

/** True when the query names an identifier, path or error class. */
export function isIdentifierQuery(query: string): boolean {
  return IDENTIFIER_RE.test(query);
}

/** True when the query looks like (the first line of) an error message. */
export function isErrorLine(query: string): boolean {
  return ERROR_LINE_RE.test(query);
}

/** Identifier- or error-shaped: keyword search should lead. */
export function isKeywordQuery(query: string): boolean {
  return isIdentifierQuery(query) || isErrorLine(query);
}

/** RRF weights for `[vector, keyword, entity]` lists for this query. */
export function fusionWeights(query: string): FusionWeights {
  return isKeywordQuery(query) ? [1, KEYWORD_LED_WEIGHT, 1] : [1, 1, 1];
}
