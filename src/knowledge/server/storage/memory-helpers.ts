/**
 * Helpers for the in-memory storage (split from memory.ts for length).
 */
import type { ObservationPatch } from "../../protocol/index.js";
import type { Row } from "./memory.js";
import { prepareObservation } from "./write-prep.js";

/** Invalidated (now or earlier) or superseded. */
export function isInvalid(
  r: { invalidatedAt: number | null; supersededBy: number | null },
  now: number,
): boolean {
  return (
    (r.invalidatedAt !== null && r.invalidatedAt <= now) ||
    r.supersededBy !== null
  );
}

/** How many of `terms` occur as tokens of the row's searchable text. */
export function termScore(r: Row, terms: readonly string[]): number {
  if (terms.length === 0) return 0;
  const tokens = new Set(
    `${r.title} ${r.content} ${r.identText}`.toLowerCase().split(/[^a-z0-9]+/),
  );
  return terms.filter((t) => tokens.has(t)).length;
}

/**
 * Apply a patch in place (re-sanitizing text and re-deriving FTS/entity
 * fields). Returns true when the embedded text changed (re-embed needed).
 */
export function applyPatch(r: Row, patch: ObservationPatch): boolean {
  const before = r.embedText;
  const p = prepareObservation({
    uid: r.uid,
    sessionId: r.sessionId,
    type: r.type,
    title: patch.title ?? r.title,
    content: patch.content ?? r.content,
    filePaths: patch.filePaths ?? r.filePaths,
    tags: patch.tags ?? r.tags,
    metadata: patch.metadata ?? r.metadata,
    timestamp: r.timestamp,
    visibility: patch.visibility ?? r.visibility,
  });
  r.title = p.title;
  r.content = p.content;
  r.filePaths = [...p.filePaths];
  r.tags = [...p.tags];
  r.metadata = { ...p.metadata };
  r.visibility = p.visibility;
  r.identText = p.identText;
  r.entityKeys = p.entityKeys;
  r.embedText = p.embedText;
  if (patch.citations !== undefined) r.citations = patch.citations;
  if (patch.invalidatedAt !== undefined) r.invalidatedAt = patch.invalidatedAt;
  if (patch.supersededBy !== undefined) r.supersededBy = patch.supersededBy;
  return r.embedText !== before;
}
