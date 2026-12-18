/**
 * Token-window chunking for documents longer than the model's context.
 *
 * About 20% of composed observations exceed 512 tokens (p95 ≈ 940). Instead
 * of silently truncating, the document is split into token windows (each
 * decoded back to text) and capped at `maxChunks`; search max-pools the
 * chunk scores per observation. Text that fits is returned unchanged, so the
 * common case never goes through a decode round-trip.
 */

import type { TokenizerLike } from "./types.js";

export interface ChunkOptions {
  /** Tokens per window, excluding special tokens. */
  maxTokens: number;
  /** Default 4 (spike decision). */
  maxChunks?: number;
  /** Tokens repeated at the start of the next window. Default 0. */
  overlap?: number;
}

export function chunkByTokens(
  text: string,
  tokenizer: TokenizerLike,
  opts: ChunkOptions,
): string[] {
  const { maxTokens } = opts;
  const maxChunks = opts.maxChunks ?? 4;
  const overlap = Math.max(0, Math.min(opts.overlap ?? 0, maxTokens - 1));
  if (!(maxTokens > 0)) throw new Error("chunkByTokens: maxTokens must be > 0");

  const ids = tokenizer.encode(text, { add_special_tokens: false });
  if (ids.length <= maxTokens) return [text];

  const chunks: string[] = [];
  const step = maxTokens - overlap;
  for (let start = 0; start < ids.length && chunks.length < maxChunks;) {
    const window = ids.slice(start, start + maxTokens);
    chunks.push(tokenizer.decode(window, { skip_special_tokens: true }));
    if (start + maxTokens >= ids.length) break;
    start += step;
  }
  return chunks;
}
