/**
 * Usage of search hits and the caller-scoped namespace listing
 * (usage + writable-namespaces plan):
 *
 * - `POST /v1/projects/{id}/usage` records that hits were used (use count,
 *   last-used time, D11 auto-promotion). Reads never count as uses.
 * - `GET /v1/namespaces?access=&project=` lists the existing namespaces the
 *   caller holds `access` on (never one it cannot read).
 */
import { z } from "zod";
import { NamespaceSchema, ProjectIdSchema } from "./ids.js";

/** Ids per usage call, as for `GET …/observations?ids=`. */
export const MAX_USAGE_IDS = 100;

export const UsageRequestSchema = z
  .object({
    ids: z.array(z.number().int().positive()).min(1).max(MAX_USAGE_IDS),
  })
  .strict();

/** Rows actually marked: ids the caller cannot see are not counted. */
export const UsageResponseSchema = z.object({
  marked: z.number().int().nonnegative(),
});

export const NAMESPACE_ACCESS = ["read", "write", "admin"] as const;

export const NamespacesQuerySchema = z.object({
  access: z.enum(NAMESPACE_ACCESS).default("read"),
  /** Applies a project-restricted token's project list. */
  project: ProjectIdSchema.optional(),
});

export const NamespacesResponseSchema = z.object({
  namespaces: z.array(NamespaceSchema),
});

export type UsageRequest = z.infer<typeof UsageRequestSchema>;
export type UsageResponse = z.infer<typeof UsageResponseSchema>;
export type NamespaceAccess = (typeof NAMESPACE_ACCESS)[number];
export type NamespacesQuery = z.infer<typeof NamespacesQuerySchema>;
export type NamespacesResponse = z.infer<typeof NamespacesResponseSchema>;
