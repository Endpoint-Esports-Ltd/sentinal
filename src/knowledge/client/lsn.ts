/**
 * Read-your-writes on the client (Phase 6, Phase 4 carry-over): every write
 * answers with its commit LSN (`x-sentinal-lsn`, `X/Y` hex halves). The
 * client keeps the highest one it saw per route and sends it back as
 * `x-sentinal-min-lsn` on project-scoped reads, so a standby that has not
 * replayed that far answers 503 `NOT_CAUGHT_UP` instead of stale data.
 *
 * Client-side copy of the server's comparator (the client never imports
 * `src/knowledge/server/**`).
 */
import { LSN_RE } from "../protocol/index.js";

function parse(lsn: string): bigint | null {
  if (!LSN_RE.test(lsn)) return null;
  const [hi, lo] = lsn.split("/") as [string, string];
  return (BigInt("0x" + hi) << 32n) | BigInt("0x" + lo);
}

/** Negative, 0 or positive like a comparator; malformed sorts first. */
export function compareLsn(a: string, b: string): number {
  const x = parse(a) ?? -1n;
  const y = parse(b) ?? -1n;
  return x < y ? -1 : x > y ? 1 : 0;
}

/** The highest LSN seen on one route. */
export class LsnTracker {
  private max: string | null = null;

  see(lsn: string | null | undefined): void {
    if (typeof lsn !== "string" || parse(lsn) === null) return;
    if (this.max === null || compareLsn(lsn, this.max) > 0) this.max = lsn;
  }

  /** The value for `x-sentinal-min-lsn`, or null before any write. */
  min(): string | null {
    return this.max;
  }
}
