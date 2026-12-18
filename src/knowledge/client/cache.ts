/**
 * Read cache for routed projects (Phase 5): the last session context per
 * input (with its ETag, for `If-None-Match`) and the remote rows seen, so a
 * read can be answered while the server is unreachable.
 *
 * Everything is scoped by `principalScope(url, bearer)`: a row cached for
 * one principal is never served to another (V17 `knowledge_cache`,
 * `remote_observations`).
 */
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { ObservationType } from "../../memory/types.js";

export interface CachedRow {
  id: number;
  uid: string | null;
  type: ObservationType;
  title: string;
  author: string | null;
  visibility: string | null;
  timestamp: number;
  filePaths: string[];
  content: string | null;
  projectId: string;
}

export interface RowInput {
  id: number;
  uid?: string | null;
  type: ObservationType;
  title: string;
  author?: string | null;
  visibility?: string | null;
  timestamp: number;
  filePaths?: string[];
  content?: string | null;
}

interface RawRow {
  remote_id: number;
  project_id: string;
  uid: string | null;
  type: ObservationType;
  title: string;
  author: string | null;
  visibility: string | null;
  timestamp: number;
  file_paths: string | null;
  content: string | null;
}

function toRow(r: RawRow): CachedRow {
  let filePaths: string[] = [];
  try {
    const v = JSON.parse(r.file_paths ?? "[]") as unknown;
    if (Array.isArray(v)) filePaths = v.filter((x) => typeof x === "string");
  } catch {
    /* corrupt cache column: no paths */
  }
  return {
    id: r.remote_id,
    uid: r.uid,
    type: r.type,
    title: r.title ?? "",
    author: r.author,
    visibility: r.visibility,
    timestamp: r.timestamp ?? 0,
    filePaths,
    content: r.content,
    projectId: r.project_id,
  };
}

/** Cache key of a context request: scope, project and its inputs. */
export function contextKey(
  scope: string,
  projectId: string,
  inputs: unknown,
): string {
  return createHash("sha256")
    .update(`${scope}\n${projectId}\n${JSON.stringify(inputs ?? null)}`)
    .digest("hex");
}

export class ReadCache {
  constructor(
    private readonly db: Database,
    private readonly now: () => number = Date.now,
  ) {}

  getContext(
    key: string,
  ): { etag: string | null; body: unknown; fetchedAt: number } | null {
    const r = this.db
      .prepare(
        "SELECT etag, body, fetched_at FROM knowledge_cache WHERE key = ?",
      )
      .get(key) as {
      etag: string | null;
      body: string;
      fetched_at: number;
    } | null;
    if (!r) return null;
    try {
      return {
        etag: r.etag,
        body: JSON.parse(r.body),
        fetchedAt: r.fetched_at,
      };
    } catch {
      return null;
    }
  }

  putContext(
    key: string,
    scope: string,
    projectId: string,
    etag: string | null,
    body: unknown,
  ): void {
    this.db
      .prepare(
        `INSERT OR REPLACE INTO knowledge_cache (key, scope, project_id, etag, body, fetched_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(key, scope, projectId, etag, JSON.stringify(body), this.now());
  }

  putRows(scope: string, projectId: string, rows: readonly RowInput[]): void {
    const stmt = this.db.prepare(
      `INSERT INTO remote_observations
         (scope, remote_id, project_id, uid, type, title, author, visibility, timestamp, file_paths, content, fetched_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (scope, remote_id) DO UPDATE SET
         project_id = excluded.project_id,
         uid = COALESCE(excluded.uid, uid),
         type = excluded.type,
         title = excluded.title,
         author = COALESCE(excluded.author, author),
         visibility = COALESCE(excluded.visibility, visibility),
         timestamp = excluded.timestamp,
         file_paths = excluded.file_paths,
         content = COALESCE(excluded.content, content),
         fetched_at = excluded.fetched_at`,
    );
    const now = this.now();
    this.db.transaction(() => {
      for (const r of rows) {
        stmt.run(
          scope,
          r.id,
          projectId,
          r.uid ?? null,
          r.type,
          r.title,
          r.author ?? null,
          r.visibility ?? null,
          r.timestamp,
          JSON.stringify(r.filePaths ?? []),
          r.content ?? null,
          now,
        );
      }
    })();
  }

  getRow(scope: string, id: number): CachedRow | null {
    const r = this.db
      .prepare(
        "SELECT * FROM remote_observations WHERE scope = ? AND remote_id = ?",
      )
      .get(scope, id) as RawRow | null;
    return r ? toRow(r) : null;
  }

  deleteRow(scope: string, id: number): void {
    this.db
      .prepare(
        "DELETE FROM remote_observations WHERE scope = ? AND remote_id = ?",
      )
      .run(scope, id);
  }

  /** Offline fallback: every query token in title or content (ASCII-case-insensitive). */
  keywordSearch(
    scope: string,
    projectId: string,
    query: string,
    limit: number,
  ): CachedRow[] {
    const tokens = query
      .split(/\s+/)
      .map((t) => t.trim())
      .filter(Boolean)
      .slice(0, 8);
    if (tokens.length === 0) return [];
    const where = tokens
      .map(
        () =>
          "(title LIKE ? ESCAPE '\\' OR COALESCE(content, '') LIKE ? ESCAPE '\\')",
      )
      .join(" AND ");
    const args: string[] = [];
    for (const t of tokens) {
      const like = `%${t.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
      args.push(like, like);
    }
    return (
      this.db
        .prepare(
          `SELECT * FROM remote_observations
            WHERE scope = ? AND project_id = ? AND ${where}
            ORDER BY timestamp DESC LIMIT ?`,
        )
        .all(scope, projectId, ...args, Math.max(1, limit)) as RawRow[]
    ).map(toRow);
  }
}
