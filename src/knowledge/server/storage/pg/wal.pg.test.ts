import { describe, expect, it } from "bun:test";
import { SQL } from "bun";
import { LSN_RE } from "../../../protocol/server-team.js";
import { compareLsn } from "../../lsn.js";
import { pgTestEnv } from "../../testing/pg-harness.js";
import { runMigrations } from "./migrate.js";
import { createPgWal } from "./wal.js";

const env = pgTestEnv();

describe.skipIf("skip" in env)("createPgWal (Postgres)", () => {
  it("should read the WAL position as the app role, monotonically", async () => {
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    const sql = new SQL({ url: pg.appUrl, max: 2 });
    try {
      const wal = createPgWal(sql);
      const a = await wal.currentLsn();
      expect(a).toMatch(LSN_RE);
      await sql`SELECT pg_logical_emit_message(false, 'p4', 'x')`.catch(
        () => {},
      );
      const b = await wal.currentLsn();
      expect(compareLsn(b, a)).toBeGreaterThanOrEqual(0);
      expect(await wal.inRecovery()).toBe(false);
      expect(await wal.replayLsn()).toBeNull();
    } finally {
      await sql.close();
      await pg.dispose();
    }
  });
});
