/**
 * `/v1` spec index/history schemas (Phase 4, D1): an idempotent snapshot
 * per `(project, slug)`, append-only events keyed by a client UUIDv7 `uid`,
 * and metrics shaped like the sidecar's `SpecMetricsData`
 * (src/sidecar/spec-routes.ts) so `spec_metrics` can read either.
 */
import { z } from "zod";
import { UidSchema } from "./ids.js";

export const MAX_SPEC_TASKS = 500;
export const MAX_SPEC_EVENTS = 100;

/** A plan slug (bare plan filename without `.md`). */
export const SpecSlugSchema = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/)
  .refine((s) => !s.includes(".."), { message: "invalid slug" });

const Ms = z.number().int().nonnegative();

export const SpecTaskSchema = z
  .object({
    position: z.number().int().nonnegative(),
    title: z.string().min(1).max(1000),
    status: z.string().min(1).max(40),
    startedAt: Ms.nullable().optional(),
    completedAt: Ms.nullable().optional(),
  })
  .strict();

export const SpecSnapshotSchema = z
  .object({
    title: z.string().min(1).max(500),
    status: z.string().min(1).max(40),
    type: z.string().max(40).optional(),
    startedAt: Ms.nullable().optional(),
    completedAt: Ms.nullable().optional(),
    tasks: z.array(SpecTaskSchema).max(MAX_SPEC_TASKS).default([]),
  })
  .strict();

export const SpecEventSchema = z
  .object({
    uid: UidSchema,
    type: z.string().min(1).max(100),
    payload: z
      .record(z.string(), z.unknown())
      .refine((p) => JSON.stringify(p).length <= 16_384, {
        message: "payload too large",
      })
      .optional(),
    at: Ms,
  })
  .strict();

export const SpecEventsRequestSchema = z
  .object({ events: z.array(SpecEventSchema).min(1).max(MAX_SPEC_EVENTS) })
  .strict();

export const SpecEventsQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(500).default(100),
  /** Events strictly before this epoch ms. */
  before: z.coerce.number().int().nonnegative().optional(),
});

export const SpecSchema = SpecSnapshotSchema.extend({
  slug: z.string(),
  updatedAt: z.number(),
});

export const SpecUpsertResponseSchema = z.object({
  slug: z.string(),
  status: z.enum(["created", "updated", "unchanged"]),
});

export const SpecEventsResponseSchema = z.object({
  events: z.array(
    z.object({
      uid: z.string(),
      type: z.string(),
      payload: z.record(z.string(), z.unknown()),
      at: z.number(),
    }),
  ),
});

export const SpecEventsAppendResponseSchema = z.object({
  inserted: z.number(),
  duplicates: z.number(),
});

/** Mirrors the sidecar's `SpecMetricsData`. */
export const SpecMetricsResponseSchema = z.object({
  spec: z
    .object({
      title: z.string(),
      status: z.string(),
      startedAt: z.number().nullable(),
      completedAt: z.number().nullable(),
    })
    .nullable(),
  tasks: z.array(
    z.object({
      position: z.number(),
      title: z.string(),
      status: z.string(),
      startedAt: z.number().nullable(),
      completedAt: z.number().nullable(),
    }),
  ),
});

export type SpecSnapshot = z.infer<typeof SpecSnapshotSchema>;
export type SpecTask = z.infer<typeof SpecTaskSchema>;
export type SpecEvent = z.infer<typeof SpecEventSchema>;
export type Spec = z.infer<typeof SpecSchema>;
export type SpecMetricsResponse = z.infer<typeof SpecMetricsResponseSchema>;
export type SpecEventsQuery = z.infer<typeof SpecEventsQuerySchema>;
