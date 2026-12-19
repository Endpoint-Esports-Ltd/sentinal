/**
 * `/v1` admin schemas (Phase 4): namespaces and their auto-assignment rules
 * (D9), assignment moves, project aliases (D6 renames), the D11 compliance
 * purge of private rows, maintenance (decay/prune/stats), the recall canary
 * and the related-projects search fan-out.
 *
 * Origin globs match the normalized origin a client sends as `displayName`
 * (`host/path`, lowercase, no scheme, no port). `*` matches within one path
 * segment; there is no `**`.
 */
import { z } from "zod";
import { NamespaceSchema, ProjectIdSchema } from "./ids.js";
import {
  ObservationIndexSchema,
  ObservationTypeSchema,
} from "./observations.js";

export const MAX_RULE_PROJECT_IDS = 500;
export const MAX_RULE_ORIGINS = 100;
export const MAX_RELATED_TARGETS = 20;
export const MAX_PURGE_IDS = 1000;

const SEGMENT = "[a-z0-9._~*-]+";
/** `host/seg[/seg…]`, `*` within a segment only. */
export const ORIGIN_GLOB_RE = new RegExp(`^[a-z0-9.-]+(?:/${SEGMENT})+$`);

export const OriginGlobSchema = z
  .string()
  .max(500)
  .regex(ORIGIN_GLOB_RE)
  .refine((g) => !g.includes("**"), { message: "`**` is not supported" });

export const NamespaceRulesSchema = z
  .object({
    projectIds: z.array(ProjectIdSchema).max(MAX_RULE_PROJECT_IDS).default([]),
    origins: z.array(OriginGlobSchema).max(MAX_RULE_ORIGINS).default([]),
    /** Auto-promote the author's private rows at this OWN `use_count` (off when absent/null). */
    autoPromoteThreshold: z
      .number()
      .int()
      .min(1)
      .max(100_000)
      .nullable()
      .optional(),
  })
  .strict();

export const NamespaceInfoSchema = z.object({
  name: NamespaceSchema,
  projects: z.number(),
  rules: NamespaceRulesSchema.optional(),
});

export const NamespaceListResponseSchema = z.object({
  namespaces: z.array(NamespaceInfoSchema),
});

export const MoveRequestSchema = z
  .object({ namespace: NamespaceSchema })
  .strict();

export const AssignmentInfoSchema = z.object({
  projectId: ProjectIdSchema,
  namespace: NamespaceSchema,
  displayName: z.string().nullable(),
  assignedAt: z.number(),
  assignedBy: z.string(),
});

export const AssignmentListResponseSchema = z.object({
  projects: z.array(AssignmentInfoSchema),
});

export const AliasRequestSchema = z
  .object({ aliasId: ProjectIdSchema, canonicalId: ProjectIdSchema })
  .strict()
  .refine((a) => a.aliasId !== a.canonicalId, {
    message: "alias and canonical ids must differ",
  });

export const AliasInfoSchema = z.object({
  aliasId: ProjectIdSchema,
  canonicalId: ProjectIdSchema,
  createdAt: z.number(),
  createdBy: z.string(),
});

export const AliasListResponseSchema = z.object({
  aliases: z.array(AliasInfoSchema),
});

export const AuditEntrySchema = z.object({
  id: z.number(),
  at: z.number(),
  actor: z.string(),
  action: z.string(),
  target: z.record(z.string(), z.unknown()),
});

export const AuditListResponseSchema = z.object({
  entries: z.array(AuditEntrySchema),
});

/** Delete PRIVATE rows (D11 compliance). Content is never returned. */
export const PurgeRequestSchema = z
  .object({
    author: z.string().min(1).max(500).optional(),
    ids: z.array(z.number().int().positive()).max(MAX_PURGE_IDS).optional(),
    /** Only rows created before this epoch ms. */
    before: z.number().int().nonnegative().optional(),
  })
  .strict();

export const PurgeResponseSchema = z.object({ deleted: z.number() });

export const MaintainRequestSchema = z
  .object({
    action: z.enum(["decay", "prune", "stats"]),
    /** Prune threshold on quality (default 0.15, like the local tool). */
    threshold: z.number().min(0).max(1).optional(),
    dryRun: z.boolean().optional(),
  })
  .strict();

export const MaintainResponseSchema = z.object({
  action: z.enum(["decay", "prune", "stats"]),
  dryRun: z.boolean(),
  /** decay: rows whose score changed; prune: rows deleted (or that would be). */
  affected: z.number().optional(),
  stats: z
    .object({
      total: z.number(),
      buckets: z.record(z.string(), z.number()),
      byType: z.record(z.string(), z.number()),
    })
    .optional(),
});

export const CanaryResponseSchema = z.object({
  recallAt10: z.number(),
  queries: z.number(),
  threshold: z.number(),
  pass: z.boolean(),
  plan: z.enum(["exact", "hnsw"]),
});

export const RelatedTargetSchema = z
  .object({ namespace: NamespaceSchema, projectId: ProjectIdSchema })
  .strict();

export const RelatedSearchRequestSchema = z
  .object({
    targets: z.array(RelatedTargetSchema).min(1).max(MAX_RELATED_TARGETS),
    query: z.string().min(1).max(2000),
    limit: z.number().int().min(1).max(50).default(10),
    types: z.array(ObservationTypeSchema).max(10).optional(),
  })
  .strict();

export const RelatedSearchResponseSchema = z.object({
  results: z.array(
    ObservationIndexSchema.extend({
      projectId: ProjectIdSchema,
      namespace: NamespaceSchema,
    }),
  ),
  /** Per requested id: searched, or unknown (unknown, forbidden or mismatched namespace alike). */
  targets: z.record(
    z.string(),
    z.union([
      z.object({ ok: z.literal(true) }),
      z.object({ unknown: z.literal(true) }),
    ]),
  ),
});

export type NamespaceRules = z.infer<typeof NamespaceRulesSchema>;
export type NamespaceInfo = z.infer<typeof NamespaceInfoSchema>;
export type AssignmentInfo = z.infer<typeof AssignmentInfoSchema>;
export type AliasInfo = z.infer<typeof AliasInfoSchema>;
export type AuditEntry = z.infer<typeof AuditEntrySchema>;
export type PurgeRequest = z.infer<typeof PurgeRequestSchema>;
export type MaintainRequest = z.infer<typeof MaintainRequestSchema>;
export type MaintainResponse = z.infer<typeof MaintainResponseSchema>;
export type CanaryResponse = z.infer<typeof CanaryResponseSchema>;
export type RelatedSearchRequest = z.infer<typeof RelatedSearchRequestSchema>;
export type RelatedSearchResponse = z.infer<typeof RelatedSearchResponseSchema>;
