/**
 * Opt-in Postgres test harness. `SENTINAL_TEST_PG_URL` must point at a
 * SUPERUSER (CI service container, local Docker): the harness creates a
 * scratch database plus two roles per run, mirroring production:
 *
 * - `sentinal_test_owner` — NOSUPERUSER, owns the database and runs migrations;
 * - `sentinal_test_app`   — the non-owner role the server connects as.
 *
 * The scratch database is dropped by `dispose()`. Nothing touches the
 * database named in the URL beyond role/database DDL.
 */
import { SQL } from "bun";

export const TEST_PG_ENV = "SENTINAL_TEST_PG_URL";
const OWNER_ROLE = "sentinal_test_owner";
const APP_ROLE = "sentinal_test_app";
/** Test-only credentials for the scratch roles. */
const TEST_PASSWORD = "sentinal_test_pw";

export interface PgTestEnv {
  /** Superuser URL for the scratch database (bypasses RLS). */
  superUrl: string;
  ownerUrl: string;
  appUrl: string;
  ownerRole: string;
  appRole: string;
  database: string;
  dispose(): Promise<void>;
}

export type PgTestAvailability =
  { skip: string } | { create(): Promise<PgTestEnv> };

function withCredentials(
  base: string,
  user: string,
  password: string,
  db: string,
): string {
  const u = new URL(base);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  u.pathname = `/${db}`;
  return u.toString();
}

async function ensureRole(su: SQL, role: string): Promise<void> {
  await su.unsafe(
    `DO $$ BEGIN
       IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${role}') THEN
         CREATE ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${TEST_PASSWORD}';
       ELSE
         ALTER ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${TEST_PASSWORD}';
       END IF;
     END $$`,
  );
}

export function pgTestEnv(
  env: Record<string, string | undefined> = process.env,
): PgTestAvailability {
  const url = env[TEST_PG_ENV]?.trim();
  if (!url) return { skip: `${TEST_PG_ENV} not set` };
  return {
    async create() {
      const database = `sentinal_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
      const admin = new SQL({ url, max: 1 });
      try {
        await ensureRole(admin, OWNER_ROLE);
        await ensureRole(admin, APP_ROLE);
        await admin.unsafe(`CREATE DATABASE ${database} OWNER ${OWNER_ROLE}`);
      } finally {
        await admin.close();
      }
      const superUrl = withCredentials(
        url,
        decodeURIComponent(new URL(url).username),
        decodeURIComponent(new URL(url).password),
        database,
      );
      const su = new SQL({ url: superUrl, max: 1 });
      try {
        await su.unsafe("CREATE EXTENSION IF NOT EXISTS vector");
      } finally {
        await su.close();
      }
      return {
        superUrl,
        ownerUrl: withCredentials(url, OWNER_ROLE, TEST_PASSWORD, database),
        appUrl: withCredentials(url, APP_ROLE, TEST_PASSWORD, database),
        ownerRole: OWNER_ROLE,
        appRole: APP_ROLE,
        database,
        async dispose() {
          const drop = new SQL({ url, max: 1 });
          try {
            await drop.unsafe(
              `DROP DATABASE IF EXISTS ${database} WITH (FORCE)`,
            );
          } finally {
            await drop.close();
          }
        },
      };
    },
  };
}
