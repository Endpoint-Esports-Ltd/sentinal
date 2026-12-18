/**
 * Citations: `{path, lines?, commit?, contentHash}` attached to an
 * observation. Only the client can see the repo, so it re-checks the hash at
 * restore time and demotes or labels stale citations. The file read is
 * injected; this module never touches the filesystem.
 */

import { createHash } from "node:crypto";

export interface LineRange {
  /** 1-based, inclusive. */
  start: number;
  end: number;
}

export interface Citation {
  /** Repo-relative path (see normalizePaths). */
  path: string;
  lines?: LineRange;
  commit?: string;
  /** citationHash() of the cited text when the citation was made. */
  contentHash: string;
}

export type CitationStatus = "fresh" | "stale" | "missing";

/** sha256 hex of `text`, with CRLF normalized to LF. */
export function citationHash(text: string): string {
  return createHash("sha256")
    .update(text.replace(/\r\n/g, "\n"), "utf8")
    .digest("hex");
}

/** The cited text: a 1-based inclusive line range, or the whole content. */
export function citedText(content: string, lines?: LineRange): string {
  if (!lines) return content;
  return content
    .replace(/\r\n/g, "\n")
    .split("\n")
    .slice(lines.start - 1, lines.end)
    .join("\n");
}

/**
 * `fresh` when the cited text still hashes the same, `stale` when it
 * changed, `missing` when the file is unreadable or the range no longer
 * exists.
 */
export async function checkCitation(
  citation: Citation,
  readFile: (path: string) => Promise<string | null> | string | null,
): Promise<CitationStatus> {
  let content: string | null;
  try {
    content = await readFile(citation.path);
  } catch {
    return "missing";
  }
  if (content === null) return "missing";
  if (citation.lines) {
    const lineCount = content.replace(/\r\n/g, "\n").split("\n").length;
    if (citation.lines.start > lineCount) return "missing";
  }
  return citationHash(citedText(content, citation.lines)) ===
    citation.contentHash
    ? "fresh"
    : "stale";
}
