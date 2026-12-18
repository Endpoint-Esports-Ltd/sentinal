/**
 * `/v1` team schemas (Phase 4, D11): the curated `shared` flag, private →
 * team promotion, the timeline `author` filter, and the commit LSN that
 * write responses carry for read-your-writes (`x-sentinal-min-lsn`).
 */
import { z } from "zod";

/** A Postgres LSN, `X/Y` in hex. */
export const LSN_RE = /^[0-9A-Fa-f]{1,8}\/[0-9A-Fa-f]{1,8}$/;
export const LsnSchema = z.string().regex(LSN_RE);

export const LSN_HEADER = "x-sentinal-lsn";
export const MIN_LSN_HEADER = "x-sentinal-min-lsn";

export const ShareRequestSchema = z.object({ shared: z.boolean() }).strict();

export const TeamMutationResponseSchema = z.object({
  id: z.number(),
  status: z.enum(["updated", "unchanged"]),
});

export const TimelineAuthorQuerySchema = z.object({
  author: z.string().min(1).max(500).optional(),
});

export type ShareRequest = z.infer<typeof ShareRequestSchema>;
