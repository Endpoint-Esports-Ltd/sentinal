/**
 * Identifier formats on the `/v1` wire (master plan, "Cross-phase contracts").
 *
 * - `projectId`: the portable project id (D6), never parsed beyond its regex.
 * - `namespace`: `^[a-z0-9][a-z0-9-]{0,62}$`.
 * - `uid`: a client-generated UUIDv7, the server's idempotency key per tenant.
 */
import { z } from "zod";
import { NAMESPACE_RE, PROJECT_ID_RE } from "../auth/principal.js";

export { NAMESPACE_RE, PROJECT_ID_RE };

/** RFC 9562 UUID version 7 (variant 10xx), lowercase or uppercase hex. */
export const UUIDV7_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export function isUuidV7(value: string): boolean {
  return UUIDV7_RE.test(value);
}

/** A fresh UUIDv7: 48-bit unix ms timestamp, then random bits. */
export function newUuidV7(now: number = Date.now()): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  let ts = now;
  for (let i = 5; i >= 0; i--) {
    bytes[i] = ts % 256;
    ts = Math.floor(ts / 256);
  }
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = [...bytes].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export const ProjectIdSchema = z.string().regex(PROJECT_ID_RE);
export const NamespaceSchema = z.string().regex(NAMESPACE_RE);
export const UidSchema = z
  .string()
  .regex(UUIDV7_RE)
  .transform((s) => s.toLowerCase());
