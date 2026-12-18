/**
 * `/v1` notification schemas (Phase 4, D1). A notification is either
 * project-scoped (`POST /v1/projects/{id}/notifications`) or namespace-global
 * (`POST /v1/namespaces/{ns}/notifications`, admin). Read state is per
 * principal subject. Creation is idempotent by the client's `uid`.
 */
import { z } from "zod";
import { NamespaceSchema, ProjectIdSchema, UidSchema } from "./ids.js";

export const NOTIFICATION_TYPES = [
  "info",
  "warning",
  "error",
  "success",
] as const;

export const NotificationCreateSchema = z
  .object({
    uid: UidSchema,
    type: z.enum(NOTIFICATION_TYPES),
    title: z.string().min(1).max(500),
    message: z.string().max(4000).optional(),
    source: z.string().max(100).optional(),
    specSlug: z.string().max(200).optional(),
  })
  .strict();

const boolish = z
  .union([z.boolean(), z.enum(["true", "false", "1", "0"])])
  .transform((v) => v === true || v === "true" || v === "1");

export const NotificationListQuerySchema = z.object({
  unread: boolish.default(true),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});

export const MarkReadRequestSchema = z
  .object({ ids: z.array(z.number().int().positive()).min(1).max(200) })
  .strict();

export const NotificationSchema = z.object({
  id: z.number(),
  uid: z.string(),
  type: z.enum(NOTIFICATION_TYPES),
  title: z.string(),
  message: z.string().nullable(),
  source: z.string().nullable(),
  specSlug: z.string().nullable(),
  namespace: NamespaceSchema,
  /** Null for a namespace-global notification. */
  projectId: ProjectIdSchema.nullable(),
  author: z.string(),
  createdAt: z.number(),
  read: z.boolean(),
});

export const NotificationListResponseSchema = z.object({
  notifications: z.array(NotificationSchema),
});

export const NotificationCreateResponseSchema = z.object({
  id: z.number(),
  status: z.enum(["created", "replayed"]),
});

export const MarkReadResponseSchema = z.object({ marked: z.number() });

export type NotificationCreate = z.infer<typeof NotificationCreateSchema>;
export type Notification = z.infer<typeof NotificationSchema>;
export type NotificationListQuery = z.infer<typeof NotificationListQuerySchema>;
