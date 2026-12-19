/**
 * WAL positions over Postgres (Phase 4, HA; contract in lsn.ts). Plain
 * functions every role may call (`pg_current_wal_lsn`, `pg_is_in_recovery`,
 * `pg_last_wal_replay_lsn` are executable by PUBLIC) — no tenant data, so
 * no `withScope`.
 */
import type { SQL } from "bun";
import type { WalAccess } from "../../lsn.js";

export function createPgWal(sql: SQL): WalAccess {
  return {
    // Every read runs in a transaction, i.e. on a connection of its own (see
    // currentLsn).
    async currentLsn() {
      // In a transaction, i.e. on a connection of its own: as a plain pooled
      // query this one occasionally never resolved under load on a
      // `--role all` replica (Task 15; 23 of 760 writes in one run, every
      // other statement — all of them transactional — unaffected).
      const [r] = await sql.begin(
        (tx) => tx`SELECT pg_current_wal_lsn()::text AS lsn`,
      );
      return r.lsn as string;
    },
    async inRecovery() {
      const [r] = await sql.begin((tx) => tx`SELECT pg_is_in_recovery() AS r`);
      return r.r === true;
    },
    async replayLsn() {
      const [r] = await sql.begin(
        (tx) => tx`SELECT pg_last_wal_replay_lsn()::text AS lsn`,
      );
      return (r.lsn as string | null) ?? null;
    },
  };
}
