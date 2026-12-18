// A throwaway pgvector Postgres for the knowledge E2E (Phase 8).
//
// One container per test file, named `phase8-knowledge-pg-<id>`, published on
// a free 127.0.0.1 port, data on tmpfs (no volume, no network of its own).
// Roles mirror production (docs/knowledge-server-operations.md): an owner
// role runs `knowledge-server migrate`, a NOSUPERUSER NOBYPASSRLS app role
// serves. `dispose()` removes the container BY NAME; nothing else in Docker
// is ever touched (no prune, no images, no other containers).

import { SQL } from "bun";
import { randomBytes, randomUUID } from "node:crypto";
import { freePort, PG_IMAGE, waitFor } from "./gate.ts";

export const PHASE8_PREFIX = "phase8-";
export const OWNER_ROLE = "sentinal_owner";
export const APP_ROLE = "sentinal_app";

export function assertPhase8Name(name: string): void {
  if (!name.startsWith(PHASE8_PREFIX)) {
    throw new Error(
      `refusing Docker resource "${name}": Phase 8 only touches ${PHASE8_PREFIX}* names`,
    );
  }
}

function docker(args: string[], timeout = 60_000) {
  const r = Bun.spawnSync(["docker", ...args], {
    stdout: "pipe",
    stderr: "pipe",
    timeout,
  });
  return {
    code: r.exitCode ?? -1,
    out: r.stdout?.toString() ?? "",
    err: r.stderr?.toString() ?? "",
  };
}

/** Names of every phase8- container (running or not). */
export function listPhase8Containers(): string[] {
  const r = docker([
    "ps",
    "-a",
    "--filter",
    `name=^${PHASE8_PREFIX}`,
    "--format",
    "{{.Names}}",
  ]);
  return r.out
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => s.startsWith(PHASE8_PREFIX));
}

export interface Phase8Db {
  name: string;
  ownerUrl: string;
  appUrl: string;
}

export interface Phase8Postgres {
  name: string;
  port: number;
  /** Superuser URL for `db` (bypasses RLS — for test assertions only). */
  superUrl(db?: string): string;
  createDatabase(db: string): Promise<Phase8Db>;
  /** One superuser query against `db`. */
  query<T = Record<string, unknown>>(
    db: string,
    sql: string,
    params?: unknown[],
  ): Promise<T[]>;
  dispose(): void;
}

export async function startPhase8Postgres(): Promise<Phase8Postgres> {
  const name = `${PHASE8_PREFIX}knowledge-pg-${randomUUID().slice(0, 8)}`;
  assertPhase8Name(name);
  const port = await freePort();
  const superPw = randomBytes(12).toString("hex");
  const ownerPw = randomBytes(12).toString("hex");
  const appPw = randomBytes(12).toString("hex");
  const run = docker([
    "run",
    "-d",
    "--rm",
    "--name",
    name,
    "-e",
    `POSTGRES_PASSWORD=${superPw}`,
    "-p",
    `127.0.0.1:${port}:5432`,
    "--tmpfs",
    "/var/lib/postgresql/data",
    PG_IMAGE,
  ]);
  if (run.code !== 0) throw new Error(`docker run ${name} failed: ${run.err}`);

  const url = (user: string, pw: string, db: string) =>
    `postgres://${user}:${pw}@127.0.0.1:${port}/${db}`;
  const superUrl = (db = "postgres") => url("postgres", superPw, db);

  const withSql = async <T>(db: string, fn: (s: SQL) => Promise<T>) => {
    const s = new SQL({ url: superUrl(db), max: 1 });
    try {
      return await fn(s);
    } finally {
      await s.close();
    }
  };

  const dispose = () => {
    assertPhase8Name(name);
    docker(["rm", "-f", name]);
  };

  try {
    // The image's entrypoint restarts the server once after initdb; wait
    // until a real query succeeds twice in a row.
    await waitFor(
      () =>
        withSql("postgres", (s) => s`SELECT 1 AS ok`)
          .then(() => withSql("postgres", (s) => s`SELECT 1 AS ok`))
          .then(() => true),
      `${name} to accept connections`,
      60_000,
      500,
    );
    await withSql("postgres", async (s) => {
      await s.unsafe(`CREATE ROLE ${OWNER_ROLE} LOGIN PASSWORD '${ownerPw}'`);
      await s.unsafe(
        `CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${appPw}'`,
      );
    });
  } catch (e) {
    dispose();
    throw e;
  }

  return {
    name,
    port,
    superUrl,
    async createDatabase(db) {
      if (!/^[a-z][a-z0-9_]{0,40}$/.test(db)) throw new Error(`bad db ${db}`);
      await withSql("postgres", (s) =>
        s.unsafe(`CREATE DATABASE ${db} OWNER ${OWNER_ROLE}`),
      );
      await withSql(db, (s) =>
        s.unsafe("CREATE EXTENSION IF NOT EXISTS vector"),
      );
      return {
        name: db,
        ownerUrl: url(OWNER_ROLE, ownerPw, db),
        appUrl: url(APP_ROLE, appPw, db),
      };
    },
    query: (db, q, params = []) =>
      withSql(db, (s) => s.unsafe(q, params as never[]) as Promise<never>),
    dispose,
  };
}
