/**
 * Memory System Type Definitions
 *
 * Core interfaces, enums, and Zod schemas for the persistent memory system.
 */

import { z } from "zod";

// ─── Enums ────────────────────────────────────────────────────────────────────

export const OBSERVATION_TYPES = [
  "decision",
  "discovery",
  "error",
  "fix",
  "pattern",
] as const;

export type ObservationType = (typeof OBSERVATION_TYPES)[number];

export const ASSISTANT_TYPES = ["claude-code", "opencode"] as const;
export type AssistantType = (typeof ASSISTANT_TYPES)[number];

// ─── Schemas ──────────────────────────────────────────────────────────────────

export const ObservationSchema = z.object({
  id: z.number(),
  sessionId: z.string(),
  projectPath: z.string(),
  timestamp: z.number(),
  type: z.enum(OBSERVATION_TYPES),
  title: z.string().min(1).max(500),
  content: z.string().min(1),
  filePaths: z.array(z.string()).default([]),
  tags: z.array(z.string()).default([]),
  metadata: z.record(z.string(), z.unknown()).default({}),
  qualityScore: z.number().min(0).max(1).default(1.0),
  // Retrieval fields (V16). Optional so every construction site compiles;
  // the store fills them on read. All times are epoch milliseconds.
  validFrom: z.number().optional(),
  invalidatedAt: z.number().nullable().optional(),
  supersededBy: z.number().nullable().optional(),
  citations: z
    .array(
      z.object({
        path: z.string(),
        contentHash: z.string(),
        lines: z.object({ start: z.number(), end: z.number() }).optional(),
        commit: z.string().optional(),
      }),
    )
    .optional(),
  lastUsedAt: z.number().nullable().optional(),
  useCount: z.number().optional(),
});

export const CreateObservationSchema = ObservationSchema.omit({
  id: true,
  qualityScore: true,
  validFrom: true,
  invalidatedAt: true,
  supersededBy: true,
  citations: true,
  lastUsedAt: true,
  useCount: true,
});

export const SessionSchema = z.object({
  id: z.string(),
  startTime: z.number(),
  endTime: z.number().nullable(),
  projectPath: z.string(),
  assistant: z.enum(ASSISTANT_TYPES),
  observationCount: z.number().default(0),
  summary: z.string().nullable(),
  transcriptPath: z.string().nullable().default(null),
  lastActive: z.number().nullable().optional().default(null),
});

export interface ListSessionsOptions {
  project?: string;
  assistant?: AssistantType;
  active?: boolean;
  limit?: number;
  offset?: number;
}

export const STALE_SESSION_THRESHOLD_MS = 24 * 60 * 60 * 1000; // 24 hours

/**
 * A session is considered "alive" if its last_active heartbeat is within this window.
 * Chosen to be comfortably above typical idle gaps between tool calls (PostToolUse
 * fires frequently), and explicitly bumped on the Stop/idle path so a session that
 * is about-to-stop counts as alive during its own stop decision.
 */
export const SESSION_LIVENESS_WINDOW_MS = 45 * 60 * 1000; // 45 minutes

export const SearchFiltersSchema = z.object({
  project: z.string().optional(),
  type: z.enum(OBSERVATION_TYPES).optional(),
  types: z.array(z.enum(OBSERVATION_TYPES)).optional(),
  tags: z.array(z.string()).optional(),
  dateStart: z.number().optional(),
  dateEnd: z.number().optional(),
  limit: z.number().min(1).max(200).default(20),
  offset: z.number().min(0).default(0),
  orderBy: z.enum(["date_desc", "date_asc", "relevance"]).default("relevance"),
  exactMatch: z.boolean().default(false),
  /** Include invalidated / superseded observations (default: hidden). */
  includeInvalid: z.boolean().optional(),
  /** Files of interest (e.g. changed files) — feeds the entity list. */
  files: z.array(z.string()).optional(),
});

// ─── Interfaces ───────────────────────────────────────────────────────────────

export type Observation = z.infer<typeof ObservationSchema>;
export type CreateObservation = z.infer<typeof CreateObservationSchema>;
export type Session = z.infer<typeof SessionSchema>;
export type SearchFilters = z.infer<typeof SearchFiltersSchema>;

export interface SearchResult {
  id: number;
  title: string;
  type: ObservationType;
  timestamp: number;
  score: number;
  estimatedTokens: number;
  snippet: string;
  tags: string[];
  filePaths: string[];
}

export interface TimelineEntry {
  id: number;
  type: ObservationType;
  title: string;
  timestamp: number;
  isAnchor: boolean;
  snippet: string;
}

export interface TimelineResult {
  anchor: number;
  entries: TimelineEntry[];
  totalBefore: number;
  totalAfter: number;
}

/** Vector search availability info attached to MemoryStats by the sidecar. */
export interface VectorSearchStats {
  status: "disabled" | "initializing" | "ready" | "unavailable";
  count: number;
  initError: string | null;
  hint: string | null;
}

/** Vectors of the current model vs all observations (Phase 10). */
export interface VectorCoverage {
  modelKey: string;
  total: number;
  covered: number;
  missing: number;
  /** Pid of the process running the re-embed, if any. */
  runningPid: number | null;
}

export interface MemoryStats {
  totalObservations: number;
  totalSessions: number;
  byType: Record<ObservationType, number>;
  byProject: Record<string, number>;
  oldestTimestamp: number | null;
  newestTimestamp: number | null;
  databaseSizeBytes: number;
  /** Present only when served by a sidecar with vector init state. */
  vector?: VectorSearchStats;
  /** Current-model vector coverage; absent before V16 or from old sidecars. */
  vectorCoverage?: VectorCoverage;
}

// ─── Raw DB Row Types ─────────────────────────────────────────────────────────

export interface RawObservation {
  id: number;
  session_id: string;
  project_path: string;
  timestamp: number;
  type: string;
  title: string;
  content: string;
  file_paths: string;
  tags: string;
  metadata: string;
  quality_score: number;
  // V16 — absent when the migration has not run.
  valid_from?: number | null;
  invalidated_at?: number | null;
  superseded_by?: number | null;
  citations?: string | null;
  last_used_at?: number | null;
  use_count?: number | null;
  idents?: string | null;
}

export interface RawSession {
  id: string;
  start_time: number;
  end_time: number | null;
  project_path: string;
  assistant: string;
  observation_count: number;
  summary: string | null;
  transcript_path: string | null;
  last_active: number | null;
}

// ─── Constants ────────────────────────────────────────────────────────────────

export const SEARCH_CONSTANTS = {
  RECENCY_WINDOW_MS: 90 * 24 * 60 * 60 * 1000, // 90 days
  DEFAULT_LIMIT: 20,
  MAX_LIMIT: 200,
  CHARS_PER_TOKEN_ESTIMATE: 4,
  SNIPPET_LENGTH: 200,
} as const;

export const NOTIFICATION_TYPES = [
  "info",
  "warning",
  "error",
  "success",
] as const;
export type NotificationType = (typeof NOTIFICATION_TYPES)[number];

export const NotificationSchema = z.object({
  id: z.number(),
  type: z.enum(NOTIFICATION_TYPES),
  title: z.string().min(1),
  message: z.string().nullable(),
  source: z.string().nullable(),
  specId: z.string().nullable(),
  sessionId: z.string().nullable(),
  /**
   * Project the notification belongs to (V13). NULL for pre-V13 rows and for
   * writers that do not supply one. Optional because a notification may arrive
   * over the sidecar wire from a pre-V13 sidecar that never sends the field.
   */
  projectPath: z.string().nullable().optional(),
  read: z.boolean(),
  createdAt: z.number(),
});

export type Notification = z.infer<typeof NotificationSchema>;

export interface RawNotification {
  id: number;
  type: string;
  title: string;
  message: string | null;
  source: string | null;
  spec_id: string | null;
  session_id: string | null;
  project_path: string | null;
  read: number;
  created_at: number;
}

export const DB_CONSTANTS = {
  DB_DIR: ".sentinal",
  DB_NAME: "memory.db",
  SCHEMA_VERSION: 17,
} as const;

// ─── TDD Cycle Types ──────────────────────────────────────────────────────────

export const TDD_CYCLE_STATES = [
  "IDLE",
  "TEST_WRITTEN",
  "RED_CONFIRMED",
  "GREEN_CONFIRMED",
] as const;

export type TddCycleState = (typeof TDD_CYCLE_STATES)[number];

export interface TddCycle {
  id: number;
  filePath: string;
  specId: string | null;
  taskPosition: number | null;
  state: TddCycleState;
  testFilePath: string | null;
  lastFailOutput: string | null;
  updatedAt: number;
  /**
   * Project the cycle belongs to (V13). NULL when the writer supplied none.
   * Optional because cycles also arrive over the sidecar wire (see
   * `SidecarRoutes.listActiveTddStates`) from a sidecar that may predate V13.
   */
  projectPath?: string | null;
}

export interface RawTddCycle {
  id: number;
  file_path: string;
  spec_id: string | null;
  task_position: number | null;
  state: string;
  test_file_path: string | null;
  last_fail_output: string | null;
  updated_at: number;
  project_path: string | null;
}

// ─── Spec Event Types ─────────────────────────────────────────────────────────

export const SPEC_EVENT_TYPES = [
  "phase_change",
  "task_update",
  "tdd_cycle",
  "verification",
  "note",
] as const;

export type SpecEventType = (typeof SPEC_EVENT_TYPES)[number];

export interface SpecEvent {
  id: number;
  specId: string;
  sessionId: string | null;
  timestamp: number;
  eventType: SpecEventType;
  details: Record<string, unknown>;
}

export interface RawSpecEvent {
  id: number;
  spec_id: string;
  session_id: string | null;
  timestamp: number;
  event_type: string;
  details: string;
}
