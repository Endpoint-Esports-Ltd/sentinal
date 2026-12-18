/**
 * `/v1` observation schemas: create, patch, full and index (trimmed) shapes,
 * timeline and stats. Timestamps are epoch ms; ids are numbers.
 *
 * D11: there is no `author` on the way in — the server sets it from the
 * principal, and `.strict()` turns a client-sent `author` into a 400.
 * `visibility` is required on every write.
 */
import { z } from "zod";
import { OBSERVATION_TYPES } from "../../memory/types.js";
import { NamespaceSchema, ProjectIdSchema, UidSchema } from "./ids.js";

export const MAX_CONTENT_CHARS = 100_000;
export const MAX_METADATA_BYTES = 16_384;
export const MAX_LIST_ITEMS = 200;

export const ObservationTypeSchema = z.enum(OBSERVATION_TYPES);
export const VisibilitySchema = z.enum(["team", "private"]);

export const CitationSchema = z
  .object({
    path: z.string().min(1).max(1000),
    lines: z.tuple([z.number().int(), z.number().int()]).optional(),
    commit: z.string().max(64).optional(),
    contentHash: z.string().min(1).max(128),
  })
  .strict();

const MetadataSchema = z
  .record(z.string(), z.unknown())
  .refine((m) => JSON.stringify(m).length <= MAX_METADATA_BYTES, {
    message: `metadata exceeds ${MAX_METADATA_BYTES} bytes`,
  });

const StringList = z.array(z.string().max(1000)).max(MAX_LIST_ITEMS);

export const ObservationCreateSchema = z
  .object({
    uid: UidSchema,
    sessionId: z.string().min(1).max(200),
    type: ObservationTypeSchema,
    title: z.string().min(1).max(500),
    content: z.string().min(1).max(MAX_CONTENT_CHARS),
    filePaths: StringList.default([]),
    tags: StringList.default([]),
    metadata: MetadataSchema.default({}),
    timestamp: z.number().int().nonnegative(),
    visibility: VisibilitySchema,
    shared: z.boolean().optional(),
    qualityScore: z.number().min(0).max(1).optional(),
    citations: z.array(CitationSchema).max(50).optional(),
    /** Assign-on-first-write hint (D9); a request, never an authority. */
    namespace: NamespaceSchema.optional(),
    /** Normalized origin for display / auto-assignment; never an authority. */
    displayName: z.string().min(1).max(500).optional(),
  })
  .strict();

export const ObservationPatchSchema = z
  .object({
    title: z.string().min(1).max(500).optional(),
    content: z.string().min(1).max(MAX_CONTENT_CHARS).optional(),
    tags: StringList.optional(),
    filePaths: StringList.optional(),
    metadata: MetadataSchema.optional(),
    citations: z.array(CitationSchema).max(50).optional(),
    invalidatedAt: z.number().int().nonnegative().nullable().optional(),
    supersededBy: z.number().int().positive().nullable().optional(),
    visibility: VisibilitySchema.optional(),
  })
  .strict()
  .refine((p) => Object.keys(p).length > 0, {
    message: "patch must change at least one field",
  });

/** Trimmed fields returned by search, timeline and context. */
export const ObservationIndexSchema = z.object({
  id: z.number(),
  uid: z.string(),
  type: ObservationTypeSchema,
  title: z.string(),
  author: z.string(),
  visibility: VisibilitySchema,
  timestamp: z.number(),
  filePaths: z.array(z.string()),
  score: z.number().optional(),
});

export const ObservationSchema = z.object({
  id: z.number(),
  uid: z.string(),
  projectId: ProjectIdSchema,
  sessionId: z.string(),
  type: ObservationTypeSchema,
  title: z.string(),
  content: z.string(),
  filePaths: z.array(z.string()),
  tags: z.array(z.string()),
  metadata: z.record(z.string(), z.unknown()),
  timestamp: z.number(),
  author: z.string(),
  visibility: VisibilitySchema,
  shared: z.boolean(),
  qualityScore: z.number(),
  citations: z.array(CitationSchema),
  validFrom: z.number().nullable(),
  invalidatedAt: z.number().nullable(),
  supersededBy: z.number().nullable(),
  lastUsedAt: z.number().nullable(),
  useCount: z.number(),
  occurrences: z.number(),
});

export const ObservationWriteResponseSchema = z.object({
  id: z.number(),
  uid: z.string(),
  status: z.enum(["created", "deduped", "replayed"]),
});

export const GetObservationsQuerySchema = z.object({
  ids: z
    .string()
    .transform((s) => s.split(",").filter(Boolean).map(Number))
    .pipe(z.array(z.number().int().positive()).min(1).max(100)),
});

export const TimelineQuerySchema = z.object({
  anchor: z.coerce.number().int().positive().optional(),
  before: z.coerce.number().int().min(0).max(50).default(10),
  after: z.coerce.number().int().min(0).max(50).default(10),
});

export const StatsResponseSchema = z.object({
  total: z.number(),
  byType: z.record(z.string(), z.number()),
  pendingEmbeddings: z.number(),
});

export type ObservationCreate = z.infer<typeof ObservationCreateSchema>;
export type ObservationPatch = z.infer<typeof ObservationPatchSchema>;
export type ObservationIndex = z.infer<typeof ObservationIndexSchema>;
export type Observation = z.infer<typeof ObservationSchema>;
export type ObservationWriteResponse = z.infer<
  typeof ObservationWriteResponseSchema
>;
export type Citation = z.infer<typeof CitationSchema>;
export type Visibility = z.infer<typeof VisibilitySchema>;
export type TimelineQuery = z.infer<typeof TimelineQuerySchema>;
export type StatsResponse = z.infer<typeof StatsResponseSchema>;
