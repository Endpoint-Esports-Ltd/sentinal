/**
 * Citations captured when an observation is written (Phase 10): for each of
 * its file paths that exists as a small file, `{path, contentHash}` with the
 * core's `citationHash`. A later check can tell whether the cited file has
 * changed since (master plan "Validity and citations").
 *
 * Relative paths resolve against `root` (the observation's workspace).
 * Best-effort: missing files, directories, oversized files and any error are
 * skipped — capture never fails a write.
 */

import { readFileSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { citationHash, type Citation } from "../retrieval/citations.js";

/** At most this many citations per observation. */
export const MAX_CITATIONS = 10;
/** Files larger than this are not hashed. */
export const MAX_CITED_BYTES = 1024 * 1024;

export function captureCitations(
  filePaths: readonly string[],
  root: string,
  opts: { maxBytes?: number; max?: number } = {},
): Citation[] {
  const maxBytes = opts.maxBytes ?? MAX_CITED_BYTES;
  const max = opts.max ?? MAX_CITATIONS;
  const out: Citation[] = [];
  const seen = new Set<string>();
  for (const path of filePaths) {
    if (out.length >= max) break;
    if (!path || seen.has(path)) continue;
    seen.add(path);
    try {
      const abs = isAbsolute(path) ? path : join(root, path);
      const st = statSync(abs);
      if (!st.isFile() || st.size > maxBytes) continue;
      out.push({ path, contentHash: citationHash(readFileSync(abs, "utf8")) });
    } catch {
      // missing / unreadable — skipped
    }
  }
  return out;
}
