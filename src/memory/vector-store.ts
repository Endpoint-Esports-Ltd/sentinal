/**
 * Vector Store
 *
 * sqlite-vec integration for semantic search.
 * Manages vector embeddings alongside the main observations table.
 *
 * Phase 10: one composed text per observation (type, title, tags, files,
 * content), embedded by the retrieval core as ≤ 4 chunk vectors in
 * `observation_vectors_v2` (cosine, tagged with the model key and project,
 * rowid `id*4 + chunk`); `observation_vector_meta` records which observations
 * are embedded with which model (the re-embed cursor). The legacy per-field
 * `observation_vectors` table is created but no longer written.
 *
 * Gracefully degrades: if sqlite-vec or Homebrew SQLite is unavailable,
 * `isAvailable()` returns false and callers fall back to FTS5-only search.
 */

import { Database } from "bun:sqlite";
import { platform } from "node:os";
import { EmbeddingService } from "./embeddings.js";
import { EMBEDDING_CONSTANTS } from "./embeddings.js";
import { SEARCH_CONSTANTS } from "./types.js";
import { composeEmbeddingText } from "../retrieval/compose.js";
import { resolveSqliteVecPath, SETUP_HINT } from "./native-deps.js";
import {
  CHUNKS_PER_OBSERVATION,
  deleteVectorRowsForObservation,
} from "./vector-cleanup.js";
import {
  countV2Vectors,
  coverageOf,
  createV2Tables,
  knnV2,
  writeObservationVectors,
} from "./vector-store-v2.js";

// ─── Types ────────────────────────────────────────────────────────────────────

/** What `indexObservation` needs from an observation. */
export interface IndexableObservation {
  id: number;
  type?: string;
  title: string;
  content: string;
  tags?: readonly string[];
  filePaths?: readonly string[];
  projectPath: string;
}

export interface VectorSearchOptions {
  limit?: number;
  /** Only this project's vectors (filtered inside the KNN). */
  project?: string;
}

export interface VectorResult {
  observationId: number;
  /** Best (smallest) cosine distance over the observation's chunks. */
  distance: number;
  /** `1 − distance` (cosine similarity). */
  score: number;
}

export interface VectorCoverage {
  covered: number;
  total: number;
}

// ─── Constants ────────────────────────────────────────────────────────────────

const HOMEBREW_SQLITE_PATHS = [
  "/opt/homebrew/opt/sqlite/lib/libsqlite3.dylib", // macOS ARM
  "/usr/local/opt/sqlite/lib/libsqlite3.dylib", // macOS Intel
];

// ─── Initialization ───────────────────────────────────────────────────────────

let customSqliteLoaded = false;

/**
 * Attempt to load Homebrew SQLite for extension support.
 * Must be called BEFORE creating any Database instances.
 * Returns true if a custom SQLite was loaded.
 */
export function loadCustomSqlite(): boolean {
  if (customSqliteLoaded) return true;
  if (platform() !== "darwin") {
    // On Linux, system SQLite usually supports extensions
    // On Windows, user must provide their own
    customSqliteLoaded = true;
    return true;
  }

  for (const path of HOMEBREW_SQLITE_PATHS) {
    try {
      Database.setCustomSQLite(path);
      customSqliteLoaded = true;
      return true;
    } catch {
      continue;
    }
  }

  return false;
}

// ─── Store ────────────────────────────────────────────────────────────────────

export class VectorStore {
  private db: Database;
  private embeddings: EmbeddingService;
  private available = false;
  private initError: string | null = null;

  constructor(db: Database, embeddings: EmbeddingService) {
    this.db = db;
    this.embeddings = embeddings;
  }

  /**
   * Initialize the vector store: load sqlite-vec extension + create tables.
   * Must be called after construction. If it fails, the store degrades gracefully.
   */
  async initialize(): Promise<void> {
    try {
      // Resolved at runtime: bare import (source) or ~/.sentinal/deps
      // (compiled binary, provisioned by `sentinal memory setup`).
      const loadablePath = await resolveSqliteVecPath();
      if (!loadablePath) {
        throw new Error(`sqlite-vec not available. ${SETUP_HINT}`);
      }
      this.db.loadExtension(loadablePath);
      this.createTables();
      this.available = true;
    } catch (error) {
      this.available = false;
      this.initError = error instanceof Error ? error.message : String(error);
    }
  }

  private createTables(): void {
    // v1 (legacy per-field MiniLM vectors) is kept so old DBs and callers
    // are unaffected; nothing writes to it any more.
    this.db.run(`
      CREATE VIRTUAL TABLE IF NOT EXISTS observation_vectors USING vec0(
        embedding float[${EMBEDDING_CONSTANTS.DIMENSIONS}],
        +observation_id INTEGER,
        +field_type TEXT,
        +project TEXT,
        +timestamp INTEGER
      )
    `);
    createV2Tables(this.db, this.embeddings.dimensions);
  }

  /** The model key the current embedder writes and searches. */
  get modelKey(): string {
    return this.embeddings.modelKey;
  }

  /** Whether sqlite-vec is loaded and the vector table exists */
  isAvailable(): boolean {
    return this.available;
  }

  /** Error message if initialization failed */
  getInitError(): string | null {
    return this.initError;
  }

  // ─── Document Management ──────────────────────────────────────────────

  /**
   * Embed an observation's composed text (`composeEmbeddingText`: type,
   * title, tags, files, content) as ≤ 4 chunk vectors tagged with the model
   * key, replacing any vectors it had, and record it in
   * `observation_vector_meta`. Returns the number of chunks written.
   *
   * The positional form is the pre-Phase-10 signature, kept for callers.
   */
  async indexObservation(obs: IndexableObservation): Promise<number>;
  async indexObservation(
    observationId: number,
    title: string,
    content: string,
    tags: string[],
    project: string,
    timestamp?: number,
  ): Promise<number>;
  async indexObservation(
    obsOrId: IndexableObservation | number,
    title?: string,
    content?: string,
    tags?: string[],
    project?: string,
  ): Promise<number> {
    if (!this.available) return 0;
    const obs: IndexableObservation =
      typeof obsOrId === "number"
        ? {
            id: obsOrId,
            title: title ?? "",
            content: content ?? "",
            tags: tags ?? [],
            projectPath: project ?? "",
          }
        : obsOrId;
    await this.embeddings.initialize();
    if (!this.embeddings.isAvailable()) return 0;
    const chunks = await this.embeddings.embedDocument(
      composeEmbeddingText({
        type: obs.type ?? "",
        title: obs.title,
        content: obs.content,
        tags: obs.tags,
        filePaths: obs.filePaths,
      }),
    );
    writeObservationVectors(this.db, obs.id, chunks, {
      modelKey: this.embeddings.modelKey,
      project: obs.projectPath,
    });
    return chunks.length;
  }

  /** Remove all vectors (v1, v2) and vector meta of an observation. */
  removeObservation(observationId: number): void {
    if (!this.available) return;
    deleteVectorRowsForObservation(this.db, observationId);
  }

  // ─── Search ───────────────────────────────────────────────────────────

  /**
   * Semantic KNN over the current model's v2 vectors, filtered by project
   * inside the KNN (vec0 metadata columns). Chunks are max-pooled per
   * observation. No recency window: freshness handles age.
   */
  async search(
    query: string,
    options: VectorSearchOptions = {},
  ): Promise<VectorResult[]> {
    if (!this.available || !this.embeddings.isAvailable()) return [];
    const limit = options.limit ?? SEARCH_CONSTANTS.DEFAULT_LIMIT;
    const q = await this.embeddings.embed(query);
    const rows = knnV2(this.db, EmbeddingService.toBlob(q), {
      k: limit * CHUNKS_PER_OBSERVATION,
      modelKey: this.embeddings.modelKey,
      project: options.project,
    });
    const best = new Map<number, number>();
    for (const r of rows) {
      const cur = best.get(r.observationId);
      if (cur === undefined || r.distance < cur) {
        best.set(r.observationId, r.distance);
      }
    }
    return [...best.entries()]
      .map(([observationId, distance]) => ({
        observationId,
        distance,
        score: 1 - distance,
      }))
      .sort((a, b) => a.distance - b.distance)
      .slice(0, limit);
  }

  // ─── Status ───────────────────────────────────────────────────────────

  /** Observations embedded with the current model, of all observations. */
  coverage(modelKey: string = this.embeddings.modelKey): VectorCoverage {
    return coverageOf(this.db, modelKey);
  }

  /** Number of v2 vector rows (chunks) of the current model. */
  getVectorCount(): number {
    if (!this.available) return 0;
    return countV2Vectors(this.db, this.embeddings.modelKey);
  }

  /** Number of legacy v1 (per-field MiniLM) vector rows. */
  getLegacyVectorCount(): number {
    if (!this.available) return 0;
    try {
      const row = this.db
        .prepare("SELECT COUNT(*) as count FROM observation_vectors")
        .get() as { count: number } | null;
      return row?.count ?? 0;
    } catch {
      return 0;
    }
  }
}
