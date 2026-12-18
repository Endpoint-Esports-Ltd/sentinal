/**
 * Migration runner (owner role) and the app-role safety check.
 *
 * `runMigrations` runs in ONE transaction that first takes a transaction-
 * scoped advisory lock, so concurrent replicas / Helm Jobs serialize and each
 * version is applied exactly once (HA rule: no per-replica state).
 */
import type { SQL } from "bun";
import { LATEST_VERSION, MIGRATIONS, RLS_TABLES } from "./schema.js";

export { LATEST_VERSION, RLS_TABLES };

/** `hashtext('sentinal-knowledge-migrate')` is computed by Postgres. */
const LOCK_KEY = "sentinal-knowledge-migrate";
export const ROLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;

export interface MigrateOptions {
  appRole: string;
  log?: (message: string) => void;
}

export async function runMigrations(
  sql: SQL,
  opts: MigrateOptions,
): Promise<{ applied: number[] }> {
  if (!ROLE_NAME_RE.test(opts.appRole)) {
    throw new Error(
      `invalid app role name (must match ${ROLE_NAME_RE.source})`,
    );
  }
  return sql.begin(async (tx) => {
    await tx`SELECT pg_advisory_xact_lock(hashtext(${LOCK_KEY}))`;
    await tx.unsafe(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer PRIMARY KEY,
      name text NOT NULL,
      applied_at timestamptz NOT NULL DEFAULT now()
    )`);
    const rows = await tx`SELECT version FROM schema_migrations`;
    const done = new Set(
      rows.map((r: { version: number }) => Number(r.version)),
    );
    const applied: number[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      opts.log?.(`applying migration ${m.version} (${m.name})`);
      await tx.unsafe(m.sql(opts.appRole));
      await tx`INSERT INTO schema_migrations (version, name) VALUES (${m.version}, ${m.name})`;
      applied.push(m.version);
    }
    return { applied };
  });
}

export interface MigrationStatus {
  applied: number;
  latest: number;
  upToDate: boolean;
}

export async function migrationStatus(sql: SQL): Promise<MigrationStatus> {
  const [exists] =
    await sql`SELECT to_regclass('schema_migrations') IS NOT NULL AS ok`;
  let applied = 0;
  if (exists?.ok) {
    const [r] =
      await sql`SELECT coalesce(max(version), 0)::int AS v FROM schema_migrations`;
    applied = Number(r?.v ?? 0);
  }
  return {
    applied,
    latest: LATEST_VERSION,
    upToDate: applied >= LATEST_VERSION,
  };
}

/**
 * Refuse a connection role that could see past RLS: a superuser, a
 * BYPASSRLS role, or one that owns (or is a member of the owner of) any
 * tenant table — an owner can `ALTER TABLE … DISABLE ROW LEVEL SECURITY`.
 */
export async function checkAppRole(
  sql: SQL,
): Promise<{ ok: boolean; reasons: string[] }> {
  const [role] =
    await sql`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`;
  const reasons: string[] = [];
  if (role?.rolsuper) reasons.push("connection role is a superuser");
  if (role?.rolbypassrls) reasons.push("connection role has BYPASSRLS");
  const names = RLS_TABLES.map((t) => `('${t}')`).join(", ");
  const owned = await sql.unsafe(
    `SELECT t.name FROM (VALUES ${names}) AS t(name)
       JOIN pg_class c ON c.oid = to_regclass(t.name)
      WHERE pg_has_role(current_user, c.relowner, 'MEMBER')`,
  );
  if (owned.length > 0 && !role?.rolsuper) {
    reasons.push(
      `connection role owns or is a member of the owner of: ${owned
        .map((r: { name: string }) => r.name)
        .join(", ")}`,
    );
  }
  return { ok: reasons.length === 0, reasons };
}
