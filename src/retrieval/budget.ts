/**
 * Token budgeting for injected context.
 *
 * The estimate matches Sentinal's existing coarse rule
 * (`SENTINAL_BYTES_PER_TOKEN`, default 3 bytes per token — see
 * src/sessions/context.ts) so budgets mean the same thing everywhere.
 */

export const DEFAULT_BYTES_PER_TOKEN = 3;

export interface TokenOptions {
  /** Overrides SENTINAL_BYTES_PER_TOKEN. */
  bytesPerToken?: number;
}

function bytesPerToken(opts: TokenOptions): number {
  if (opts.bytesPerToken && opts.bytesPerToken > 0) return opts.bytesPerToken;
  const env = Number.parseFloat(process.env.SENTINAL_BYTES_PER_TOKEN ?? "");
  return Number.isFinite(env) && env > 0 ? env : DEFAULT_BYTES_PER_TOKEN;
}

const encoder = new TextEncoder();

/** ceil(UTF-8 bytes / bytes-per-token). */
export function estimateTokens(text: string, opts: TokenOptions = {}): number {
  if (!text) return 0;
  return Math.ceil(encoder.encode(text).length / bytesPerToken(opts));
}

export interface PackOptions extends TokenOptions {
  maxItems?: number;
}

export interface Packed<T> {
  items: T[];
  usedTokens: number;
  /** Items that did not fit. */
  skipped: number;
}

/**
 * Greedily keep items in order while they fit; an item that does not fit is
 * skipped (a later, smaller one may still fit). Never exceeds `tokens`.
 */
export function packToBudget<T extends { text: string }>(
  items: readonly T[],
  tokens: number,
  opts: PackOptions = {},
): Packed<T> {
  const out: T[] = [];
  let used = 0;
  let skipped = 0;
  for (const item of items) {
    if (opts.maxItems !== undefined && out.length >= opts.maxItems) break;
    const cost = estimateTokens(item.text, opts);
    if (used + cost > tokens) {
      skipped++;
      continue;
    }
    out.push(item);
    used += cost;
  }
  return { items: out, usedTokens: used, skipped };
}
