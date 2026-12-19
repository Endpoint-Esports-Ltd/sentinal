/**
 * Postgres WAL positions for read-your-writes (Phase 4, HA).
 *
 * Writes answer with the commit LSN: `pg_current_wal_lsn()` read AFTER the
 * write transaction committed, so it is ≥ the commit record. A later read
 * may send it back as `x-sentinal-min-lsn`; on a primary the gate is a
 * no-op, on a standby it waits (≤ 1 s by default) for
 * `pg_last_wal_replay_lsn() ≥ min`, else the route answers 503
 * `NOT_CAUGHT_UP`. Read replicas themselves are out of scope; this is the
 * contract they will need.
 */

/** `X/Y` (hex halves) → a 64-bit position; null when malformed. */
export function parseLsn(lsn: string): bigint | null {
  const m = /^([0-9A-Fa-f]{1,8})\/([0-9A-Fa-f]{1,8})$/.exec(lsn);
  if (!m) return null;
  return (BigInt("0x" + m[1]) << 32n) | BigInt("0x" + m[2]);
}

/** Negative, 0 or positive like a comparator; malformed sorts first. */
export function compareLsn(a: string, b: string): number {
  const x = parseLsn(a) ?? -1n;
  const y = parseLsn(b) ?? -1n;
  return x < y ? -1 : x > y ? 1 : 0;
}

export interface LsnSource {
  inRecovery(): Promise<boolean>;
  /** `pg_last_wal_replay_lsn()` (null on a primary). */
  replayLsn(): Promise<string | null>;
}

/** WAL access for the commit LSN and the read gate (Postgres only). */
export interface WalAccess extends LsnSource {
  /** `pg_current_wal_lsn()`, read after the write committed. */
  currentLsn(): Promise<string>;
}

export const DEFAULT_LSN_WAIT_MS = 1000;

/** True once `min` is visible here (immediately on a primary). */
export async function waitForLsn(
  src: LsnSource,
  min: string,
  o: { timeoutMs?: number; pollMs?: number } = {},
): Promise<boolean> {
  if (!(await src.inRecovery())) return true;
  const deadline = Date.now() + (o.timeoutMs ?? DEFAULT_LSN_WAIT_MS);
  const poll = o.pollMs ?? 20;
  for (;;) {
    const at = await src.replayLsn();
    if (at !== null && compareLsn(at, min) >= 0) return true;
    if (Date.now() >= deadline) return false;
    await Bun.sleep(poll);
  }
}
