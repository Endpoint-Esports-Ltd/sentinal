/**
 * Error codes the Phase 4 routes add on top of the Phase 2 `ERROR_CODES`
 * (protocol/meta.ts, which Wave 3 phases do not edit). Mostly admin routes;
 * `NOT_CAUGHT_UP` answers a read whose `x-sentinal-min-lsn` a standby has not
 * replayed yet; `MODEL_NOT_READY` a recall canary before the embedder warmed;
 * `WRITE_TIMEOUT` (503) a write that did not finish within `WRITE_TIMEOUT_MS`
 * — retry with the same uid (a write that did commit replays).
 */
import { z } from "zod";
import { ERROR_CODES } from "./meta.js";

export const PHASE4_ERROR_CODES = [
  "NAMESPACE_NOT_EMPTY",
  "NAMESPACE_EXISTS",
  "ALIAS_CONFLICT",
  "NOT_CAUGHT_UP",
  "MODEL_NOT_READY",
  "WRITE_TIMEOUT",
] as const;

export const SERVER_ERROR_CODES = [
  ...ERROR_CODES,
  ...PHASE4_ERROR_CODES,
] as const;

export type ServerErrorCode = (typeof SERVER_ERROR_CODES)[number];

export const ServerErrorBodySchema = z.object({
  error: z.enum(SERVER_ERROR_CODES),
  detail: z.string().optional(),
});
