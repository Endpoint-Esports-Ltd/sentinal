/**
 * `/v1` search, batch search, context and session-context schemas.
 */
import { z } from "zod";
import { ProjectIdSchema } from "./ids.js";
import {
  ObservationIndexSchema,
  ObservationTypeSchema,
} from "./observations.js";

export const MAX_BATCH_QUERIES = 8;
export const DEFAULT_CONTEXT_BUDGET = 1500;
export const MAX_CONTEXT_BUDGET = 8000;

export const SearchRequestSchema = z
  .object({
    query: z.string().min(1).max(2000),
    limit: z.number().int().min(1).max(50).default(10),
    types: z.array(ObservationTypeSchema).max(10).optional(),
    author: z.string().min(1).max(500).optional(),
    /** Files the caller is working on — boosts matching entities. */
    files: z.array(z.string().max(1000)).max(200).optional(),
    includeInvalid: z.boolean().optional(),
  })
  .strict();

export const SearchResponseSchema = z.object({
  results: z.array(ObservationIndexSchema),
  /** Set when vectors were unavailable and only full text ranked. */
  degraded: z.literal("fts-only").optional(),
});

export const BatchSearchRequestSchema = z
  .object({
    queries: z
      .array(SearchRequestSchema.extend({ projectId: ProjectIdSchema }))
      .min(1)
      .max(MAX_BATCH_QUERIES),
  })
  .strict();

export const BatchSearchResponseSchema = z.object({
  results: z.array(
    z.union([SearchResponseSchema, z.object({ error: z.string() })]),
  ),
});

export const ContextQuerySchema = z.object({
  query: z.string().min(1).max(2000),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const SessionContextRequestSchema = z
  .object({
    query: z.string().max(2000).optional(),
    branch: z.string().max(500).optional(),
    plan: z.string().max(1000).optional(),
    task: z.string().max(1000).optional(),
    lastPrompt: z.string().max(4000).optional(),
    changedFiles: z.array(z.string().max(1000)).max(200).default([]),
    budgetTokens: z
      .number()
      .int()
      .min(1)
      .max(MAX_CONTEXT_BUDGET)
      .default(DEFAULT_CONTEXT_BUDGET),
    diversify: z.boolean().optional(),
  })
  .strict();

export const ContextResponseSchema = z.object({
  text: z.string(),
  items: z.array(ObservationIndexSchema),
  usedTokens: z.number().optional(),
  degraded: z.literal("fts-only").optional(),
});

export type SearchRequest = z.infer<typeof SearchRequestSchema>;
export type SearchResponse = z.infer<typeof SearchResponseSchema>;
export type BatchSearchRequest = z.infer<typeof BatchSearchRequestSchema>;
export type SessionContextRequest = z.infer<typeof SessionContextRequestSchema>;
export type ContextResponse = z.infer<typeof ContextResponseSchema>;
