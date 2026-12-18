/**
 * Request deadline for writes (Phase 4 Task 15 load finding): a write that
 * has not answered within `WRITE_TIMEOUT_MS` gets 503 `WRITE_TIMEOUT` — a
 * retryable answer instead of a request that never returns. The work is not
 * cancelled: if it commits later, the client's retry with the same uid (or
 * the same idempotent mutation) replays it.
 *
 * Applied by the dispatcher to every authenticated non-GET route except
 * `/admin/` ones (purge, maintain, canary may legitimately run longer).
 */
import { errorResponse } from "./http.js";

export const DEFAULT_WRITE_TIMEOUT_MS = 30_000;

/** `label` is the route template (`/v1/projects/{pid}/...`). */
export function isBoundedWrite(method: string, label: string): boolean {
  if (method === "GET" || method === "HEAD") return false;
  return !label.includes("/admin/");
}

export async function withWriteTimeout(
  ms: number,
  work: () => Promise<Response>,
): Promise<Response> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<Response>((resolve) => {
    timer = setTimeout(() => resolve(errorResponse("WRITE_TIMEOUT", 503)), ms);
  });
  try {
    return await Promise.race([work(), timeout]);
  } finally {
    clearTimeout(timer);
  }
}
