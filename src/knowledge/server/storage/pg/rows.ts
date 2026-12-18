/**
 * Column lists and row → protocol mappers for the Postgres storage.
 */
import type {
  Citation,
  Observation,
  ObservationIndex,
} from "../../../protocol/index.js";
import type { Candidate } from "../types.js";
import { ms, num } from "./tx.js";

export const OBS_COLS = `id, uid::text AS uid, project_id, session_id, type, title, content,
  file_paths, tags, metadata, created_at, author, visibility, shared, quality_score,
  citations, valid_from, invalidated_at, superseded_by, last_used_at, use_count, occurrences`;

/** Candidate columns of `observations o` (index + ranking fields). */
export const CAND_COLS = `o.id, o.uid::text AS uid, o.type, o.title, o.author, o.visibility,
  o.created_at, o.file_paths, o.quality_score, o.last_used_at, o.use_count,
  o.invalidated_at, o.superseded_by, o.shared`;

export interface ObsRow {
  id: string | number;
  uid: string;
  project_id: string;
  session_id: string;
  type: Observation["type"];
  title: string;
  content: string;
  file_paths: string[];
  tags: string[];
  metadata: Record<string, unknown>;
  created_at: Date;
  author: string;
  visibility: Observation["visibility"];
  shared: boolean;
  quality_score: number;
  citations: Citation[];
  valid_from: Date | null;
  invalidated_at: Date | null;
  superseded_by: string | number | null;
  last_used_at: Date | null;
  use_count: number;
  occurrences: number;
}

export type CandRow = Pick<
  ObsRow,
  | "id"
  | "uid"
  | "type"
  | "title"
  | "author"
  | "visibility"
  | "created_at"
  | "file_paths"
  | "quality_score"
  | "last_used_at"
  | "use_count"
  | "invalidated_at"
  | "superseded_by"
  | "shared"
> & { entity_match?: boolean };

/** A jsonb column (object, or a string from some drivers) with a fallback. */
export const json = <T>(v: unknown, fallback: T): T =>
  typeof v === "string" ? (JSON.parse(v) as T) : ((v as T) ?? fallback);

export function toObservation(r: ObsRow): Observation {
  return {
    id: num(r.id),
    uid: r.uid,
    projectId: r.project_id,
    sessionId: r.session_id,
    type: r.type,
    title: r.title,
    content: r.content,
    filePaths: [...(r.file_paths ?? [])],
    tags: [...(r.tags ?? [])],
    metadata: json(r.metadata, {}),
    timestamp: ms(r.created_at)!,
    author: r.author,
    visibility: r.visibility,
    shared: r.shared,
    qualityScore: Number(r.quality_score),
    citations: json(r.citations, []),
    validFrom: ms(r.valid_from),
    invalidatedAt: ms(r.invalidated_at),
    supersededBy: r.superseded_by === null ? null : num(r.superseded_by),
    lastUsedAt: ms(r.last_used_at),
    useCount: num(r.use_count),
    occurrences: num(r.occurrences),
  };
}

export function toIndex(r: CandRow): ObservationIndex {
  return {
    id: num(r.id),
    uid: r.uid,
    type: r.type,
    title: r.title,
    author: r.author,
    visibility: r.visibility,
    timestamp: ms(r.created_at)!,
    filePaths: [...(r.file_paths ?? [])],
  };
}

export function toCandidate(r: CandRow): Candidate {
  return {
    ...toIndex(r),
    qualityScore: Number(r.quality_score),
    lastUsedAt: ms(r.last_used_at),
    useCount: num(r.use_count),
    invalidatedAt: ms(r.invalidated_at),
    supersededBy: r.superseded_by === null ? null : num(r.superseded_by),
    shared: r.shared,
    entityMatch: r.entity_match === true,
  };
}
