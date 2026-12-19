/**
 * `/v1/meta`, `/v1/locate`, project assignment, and the error body.
 */
import { z } from "zod";
import { NamespaceSchema } from "./ids.js";

export const PROTOCOL_VERSION = 1;
export const MAX_LOCATE_IDS = 100;

export const MetaResponseSchema = z.object({
  serverVersion: z.string(),
  protocol: z.literal(PROTOCOL_VERSION),
  embeddingModel: z.object({
    id: z.string(),
    dim: z.number(),
    dtype: z.string(),
    modelKey: z.string(),
  }),
  capabilities: z.array(z.string()),
});

/** Ids are not validated individually: malformed ids answer `unknown` too. */
export const LocateRequestSchema = z
  .object({
    projectIds: z.array(z.string().max(200)).min(1).max(MAX_LOCATE_IDS),
  })
  .strict();

export const LocateResultSchema = z.union([
  z.object({ namespace: NamespaceSchema }),
  z.object({ unknown: z.literal(true) }),
]);

export const LocateResponseSchema = z.object({
  results: z.record(z.string(), LocateResultSchema),
});

export const AssignmentRequestSchema = z
  .object({
    namespace: NamespaceSchema,
    displayName: z.string().min(1).max(500).optional(),
  })
  .strict();

export const AssignmentResponseSchema = z.object({
  namespace: NamespaceSchema,
  status: z.enum(["assigned", "unchanged"]),
});

export const ERROR_CODES = [
  "PROJECT_NOT_FOUND",
  "PROJECT_UNASSIGNED",
  "PROJECT_ALREADY_ASSIGNED",
  "NAMESPACE_NOT_FOUND",
  "UID_CONFLICT",
  "INVALID_REQUEST",
  "RATE_LIMITED",
  "NOT_FOUND",
  "FORBIDDEN",
  "UNAUTHORIZED",
  "INTERNAL",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export const ErrorBodySchema = z.object({
  error: z.enum(ERROR_CODES),
  detail: z.string().optional(),
  writableNamespaces: z.array(NamespaceSchema).optional(),
});

export type MetaResponse = z.infer<typeof MetaResponseSchema>;
export type LocateRequest = z.infer<typeof LocateRequestSchema>;
export type LocateResponse = z.infer<typeof LocateResponseSchema>;
export type AssignmentRequest = z.infer<typeof AssignmentRequestSchema>;
export type ErrorBody = z.infer<typeof ErrorBodySchema>;
