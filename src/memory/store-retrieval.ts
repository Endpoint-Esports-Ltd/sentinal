/**
 * MemoryStore — retrieval layer (Phase 10, schema V16).
 *
 * Sits between `MemoryStoreSessions` and `MemoryStoreObservations`:
 * - the write-path enrichment `insertObservation` / `updateObservation` call
 *   (`idents` for the v2 FTS, `valid_from`, `observation_entities`);
 * - supersession, invalidation, usage and citations;
 * - deserialization of observation rows, including the V16 fields.
 *
 * Every method degrades to a no-op on a DB where V16 has not run (its
 * columns are probed once), so a failed migration never breaks writes.
 */

import type { Citation } from "../retrieval/citations.js";
import { extractEntities } from "../retrieval/entities.js";
import { findSuperseded } from "../retrieval/supersession.js";
import { observationIdents } from "./migrations-v16.js";
import { MemoryStoreSessions } from "./store-sessions.js";
import type { SQLQueryBindings } from "bun:sqlite";
import type {
  Observation,
  ObservationType,
  RawObservation,
  SearchFilters,
} from "./types.js";

/** Newest same-project/type rows sharing a file, checked per insert. */
const SUPERSESSION_CANDIDATES = 50;

interface Enrichable {
  title: string;
  content: string;
  filePaths: readonly string[];
}

export interface EntityMatchOptions {
  project?: string;
  limit: number;
}

export abstract class MemoryStoreRetrieval extends MemoryStoreSessions {
  private v16: boolean | null = null;

  /** True when the V16 columns exist (probed once per store). */
  protected hasRetrievalSchema(): boolean {
    this.v16 ??= (
      this.db.prepare("PRAGMA table_info(observations)").all() as {
        name: string;
      }[]
    ).some((c) => c.name === "idents");
    return this.v16;
  }

  /**
   * Extra INSERT columns/values: `idents` (indexed by the v2 FTS trigger in
   * the same statement) and `valid_from` (= the observation's timestamp).
   */
  protected retrievalInsert(obs: Enrichable & { timestamp: number }): {
    cols: string[];
    vals: (string | number)[];
  } {
    if (!this.hasRetrievalSchema()) return { cols: [], vals: [] };
    return {
      cols: ["idents", "valid_from"],
      vals: [
        observationIdents(obs.title, obs.content, obs.filePaths),
        obs.timestamp,
      ],
    };
  }

  /** `idents` to SET on update (null without the V16 schema). */
  protected retrievalIdents(obs: Enrichable): string | null {
    if (!this.hasRetrievalSchema()) return null;
    return observationIdents(obs.title, obs.content, obs.filePaths);
  }

  /** Replace an observation's entities. */
  protected replaceEntities(id: number, obs: Enrichable): void {
    if (!this.hasRetrievalSchema()) return;
    const ins = this.db.prepare(
      "INSERT OR IGNORE INTO observation_entities (observation_id, kind, value) VALUES (?, ?, ?)",
    );
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM observation_entities WHERE observation_id = ?")
        .run(id);
      for (const e of extractEntities({
        title: obs.title,
        content: obs.content,
        filePaths: obs.filePaths,
      })) {
        ins.run(id, e.kind, e.value);
      }
    })();
  }

  // ─── Supersession / validity ──────────────────────────────────────────

  /**
   * Apply the deterministic supersession rule for a newly inserted row:
   * older rows of the same project and type, sharing a file path, not yet
   * superseded (newest 50) → `superseded_by = obs.id` when `findSuperseded`
   * says so. Returns the superseded ids.
   */
  supersedeOlder(obs: Observation): number[] {
    if (!this.hasRetrievalSchema() || obs.filePaths.length === 0) return [];
    const marks = obs.filePaths.map(() => "?").join(",");
    const rows = this.db
      .prepare(
        `SELECT * FROM observations o
         WHERE o.project_path = ? AND o.type = ? AND o.id != ?
           AND o.superseded_by IS NULL
           AND EXISTS (SELECT 1 FROM json_each(o.file_paths) f WHERE f.value IN (${marks}))
         ORDER BY o.timestamp DESC, o.id DESC
         LIMIT ${SUPERSESSION_CANDIDATES}`,
      )
      .all(
        obs.projectPath,
        obs.type,
        obs.id,
        ...obs.filePaths,
      ) as RawObservation[];
    const ids = findSuperseded(
      obs,
      rows.map((r) => this.deserializeObservation(r)),
    ) as number[];
    if (ids.length > 0) {
      const upd = this.db.prepare(
        "UPDATE observations SET superseded_by = ? WHERE id = ?",
      );
      this.db.transaction(() => {
        for (const id of ids) upd.run(obs.id, id);
      })();
    }
    return ids;
  }

  /** Mark an observation invalid from `at` (epoch ms). */
  invalidate(id: number, at: number = Date.now()): boolean {
    if (!this.hasRetrievalSchema()) return false;
    const exists = this.db
      .prepare("SELECT 1 FROM observations WHERE id = ?")
      .get(id);
    if (!exists) return false;
    this.db
      .prepare("UPDATE observations SET invalidated_at = ? WHERE id = ?")
      .run(at, id);
    return true;
  }

  /** One use per id occurrence; never changes `timestamp`. */
  recordUse(ids: readonly number[], at: number = Date.now()): void {
    if (!this.hasRetrievalSchema() || ids.length === 0) return;
    const counts = new Map<number, number>();
    for (const id of ids) counts.set(id, (counts.get(id) ?? 0) + 1);
    const upd = this.db.prepare(
      "UPDATE observations SET use_count = use_count + ?, last_used_at = ? WHERE id = ?",
    );
    this.db.transaction(() => {
      for (const [id, n] of counts) upd.run(n, at, id);
    })();
  }

  setCitations(id: number, citations: readonly Citation[]): void {
    if (!this.hasRetrievalSchema()) return;
    this.db
      .prepare("UPDATE observations SET citations = ? WHERE id = ?")
      .run(JSON.stringify(citations), id);
  }

  /** A project's pinned observations (`metadata.pinned`), best quality first. */
  pinnedObservations(project: string, limit: number): Observation[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM observations
         WHERE project_path = ? AND json_extract(metadata, '$.pinned') = 1
         ORDER BY quality_score DESC, timestamp DESC, id DESC LIMIT ?`,
      )
      .all(project, limit) as RawObservation[];
    return rows.map((r) => this.deserializeObservation(r));
  }

  /** Observation ids with an entity equal to one of `values`, newest first. */
  entityMatches(values: readonly string[], opts: EntityMatchOptions): number[] {
    if (!this.hasRetrievalSchema() || values.length === 0) return [];
    const marks = values.map(() => "?").join(",");
    const params: (string | number)[] = [...values];
    let sql = `SELECT o.id FROM observations o
      WHERE o.id IN (SELECT observation_id FROM observation_entities WHERE value IN (${marks}))`;
    if (opts.project) {
      sql += " AND o.project_path = ?";
      params.push(opts.project);
    }
    sql += " ORDER BY o.timestamp DESC, o.id DESC LIMIT ?";
    params.push(opts.limit);
    return (
      this.db.prepare(sql).all(...params) as {
        id: number;
      }[]
    ).map((r) => r.id);
  }

  // ─── Search SQL ───────────────────────────────────────────────────────

  /** The FTS table and its relevance order (v2 + bm25 with title ×2). */
  protected ftsSource(): { table: string; order: string } {
    return this.hasRetrievalSchema()
      ? {
          table: "observations_fts_v2",
          order: "bm25(observations_fts_v2, 2.0, 1.0, 1.0, 1.0, 1.0)",
        }
      : { table: "observations_fts", order: "rank" };
  }

  /**
   * WHERE clauses (each starting with ` AND`) for `filters` on alias `o`.
   * Unless `includeInvalid`, invalidated (at or before now) and superseded
   * rows are excluded.
   */
  protected buildFilterClauses(
    filters: SearchFilters,
    params: SQLQueryBindings[],
  ): string {
    let sql = "";
    if (filters.project) {
      sql += ` AND o.project_path = ?`;
      params.push(filters.project);
    }
    if (filters.type) {
      sql += ` AND o.type = ?`;
      params.push(filters.type);
    }
    if (filters.types && filters.types.length > 0) {
      sql += ` AND o.type IN (${filters.types.map(() => "?").join(",")})`;
      params.push(...filters.types);
    }
    if (filters.dateStart) {
      sql += ` AND o.timestamp >= ?`;
      params.push(filters.dateStart);
    }
    if (filters.dateEnd) {
      sql += ` AND o.timestamp <= ?`;
      params.push(filters.dateEnd);
    }
    for (const tag of filters.tags ?? []) {
      sql += ` AND o.tags LIKE ?`;
      params.push(`%"${tag}"%`);
    }
    if (!filters.includeInvalid && this.hasRetrievalSchema()) {
      sql += ` AND o.superseded_by IS NULL AND (o.invalidated_at IS NULL OR o.invalidated_at > ?)`;
      params.push(Date.now());
    }
    return sql;
  }

  // ─── Deserialization ──────────────────────────────────────────────────

  protected deserializeObservation(row: RawObservation): Observation {
    const obs: Observation = {
      id: row.id,
      sessionId: row.session_id,
      projectPath: row.project_path,
      timestamp: row.timestamp,
      type: row.type as ObservationType,
      title: row.title,
      content: row.content,
      filePaths: JSON.parse(row.file_paths || "[]"),
      tags: JSON.parse(row.tags || "[]"),
      metadata: JSON.parse(row.metadata || "{}"),
      qualityScore: row.quality_score ?? 1.0,
    };
    if (row.idents === undefined) return obs; // pre-V16 row shape
    return {
      ...obs,
      validFrom: row.valid_from ?? row.timestamp,
      invalidatedAt: row.invalidated_at ?? null,
      supersededBy: row.superseded_by ?? null,
      citations: parseCitations(row.citations),
      lastUsedAt: row.last_used_at ?? null,
      useCount: row.use_count ?? 0,
    };
  }
}

function parseCitations(raw: string | null | undefined): Citation[] {
  try {
    const v = JSON.parse(raw || "[]") as unknown;
    return Array.isArray(v) ? (v as Citation[]) : [];
  } catch {
    return [];
  }
}
