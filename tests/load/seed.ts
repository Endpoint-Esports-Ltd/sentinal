#!/usr/bin/env bun
/**
 * Load-suite seeder (Phase 4 Task 15). Prepares a dedicated database and
 * one project per size, then writes `<out>/seed.json` for run.sh / k6:
 *
 *   bun tests/load/seed.ts --admin-url postgres://postgres:pw@127.0.0.1:5432/postgres \
 *     --db sentinal_load --sizes 1000,10000,100000 --out $TMPDIR/sentinal-load
 *
 * - Creates the database and a `sentinal_load_app` login role
 *   (NOSUPERUSER NOBYPASSRLS) when missing, then runs the migrations with
 *   the admin URL as owner.
 * - Rows are synthetic and bulk-inserted inside an RLS scope: 64 topic
 *   clusters, titles/contents drawn from a cluster vocabulary plus common
 *   words, and a clustered unit vector per row stored under the server
 *   model's key, so no embedding job runs. The vector half therefore
 *   measures latency, not relevance.
 * - Idempotent: a project already holding its size is reused.
 * - Writes a load token to `<out>/tokens.json` (`tokens-admin`, 0600) and
 *   the token itself into seed.json (0600), which lives outside the repo.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { SQL } from "bun";
import { runMigrations } from "../../src/knowledge/server/storage/pg/migrate.js";
import { addToken } from "../../src/knowledge/server/tokens-admin.js";
import { DEFAULT_MODEL, vectorModelKey } from "../../src/retrieval/models.js";

const TENANT = "load";
const APP_ROLE = "sentinal_load_app";
const APP_PASSWORD = "sentinal-load";
const CLUSTERS = 64;
const DIM = 384;
const BATCH = 1000;
const MODEL_KEY = vectorModelKey(DEFAULT_MODEL, DEFAULT_MODEL.dtype);

/** Deterministic PRNG (mulberry32) so every run seeds the same corpus. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const SYL = [
  "ka",
  "lo",
  "mi",
  "ten",
  "ra",
  "vo",
  "su",
  "pel",
  "dor",
  "qui",
  "zan",
  "bri",
  "fo",
  "gle",
  "hu",
  "nex",
];
function word(i: number): string {
  let s = "";
  let n = i + 17;
  do {
    s += SYL[n % SYL.length];
    n = Math.floor(n / SYL.length);
  } while (n > 0);
  return s;
}
const COMMON = [
  "sidecar",
  "retry",
  "config",
  "worktree",
  "test",
  "fix",
  "plan",
  "cache",
  "server",
  "client",
  "error",
  "build",
  "token",
  "schema",
  "index",
  "query",
];
const TOPICS = Array.from({ length: CLUSTERS }, (_, c) =>
  Array.from({ length: 30 }, (_, k) => word(c * 30 + k)),
);

function gaussian(r: () => number): number {
  return Math.sqrt(-2 * Math.log(r() || 1e-12)) * Math.cos(2 * Math.PI * r());
}

const CENTERS = (() => {
  const r = rng(42);
  return Array.from({ length: CLUSTERS }, () =>
    Array.from({ length: DIM }, () => gaussian(r)),
  );
})();

/** A unit vector near cluster `c`'s center, as a pgvector literal. */
export function vector(c: number, r: () => number): string {
  const v = CENTERS[c]!.map((x) => x + 0.6 * gaussian(r));
  const n = Math.hypot(...v);
  return `[${v.map((x) => (x / n).toFixed(5)).join(",")}]`;
}

function pick<T>(xs: readonly T[], r: () => number): T {
  return xs[Math.floor(r() * xs.length)]!;
}

function text(c: number, n: number, r: () => number): string {
  return Array.from({ length: n }, () =>
    r() < 0.6 ? pick(TOPICS[c]!, r) : pick(COMMON, r),
  ).join(" ");
}

export function projectId(size: number): string {
  return "pid1_" + size.toString(16).padStart(64, "0");
}

/** Three-word queries: two topic words of one cluster + a common word. */
export function queries(count: number): string[] {
  const r = rng(7);
  return Array.from({ length: count }, () => {
    const c = Math.floor(r() * CLUSTERS);
    return `${pick(TOPICS[c]!, r)} ${pick(TOPICS[c]!, r)} ${pick(COMMON, r)}`;
  });
}

async function ensureDatabase(adminUrl: string, db: string): Promise<string> {
  if (!/^[a-z_][a-z0-9_]*$/.test(db)) throw new Error("bad --db name");
  const admin = new SQL({ url: adminUrl, max: 1 });
  try {
    const [row] =
      await admin`SELECT 1 AS ok FROM pg_database WHERE datname = ${db}`;
    if (!row) await admin.unsafe(`CREATE DATABASE ${db}`);
    const [role] =
      await admin`SELECT 1 AS ok FROM pg_roles WHERE rolname = ${APP_ROLE}`;
    if (!role) {
      await admin.unsafe(
        `CREATE ROLE ${APP_ROLE} LOGIN NOSUPERUSER NOBYPASSRLS PASSWORD '${APP_PASSWORD}'`,
      );
    }
  } finally {
    await admin.close();
  }
  const u = new URL(adminUrl);
  u.pathname = `/${db}`;
  return u.toString();
}

const SCOPE_SQL =
  "SELECT set_config('sentinal.tenant', 'load', true), set_config('sentinal.subject', 'load-seed', true)";

async function seedProject(owner: SQL, size: number): Promise<void> {
  const pid = projectId(size);
  const [existing] = await owner.begin(async (tx) => {
    await tx.unsafe(SCOPE_SQL);
    return tx`SELECT row_count FROM projects WHERE tenant_id = ${TENANT} AND project_id = ${pid}`;
  });
  if (existing && Number(existing.row_count) >= size) return;
  const r = rng(size);
  await owner.begin(async (tx) => {
    await tx.unsafe(SCOPE_SQL);
    await tx`INSERT INTO tenants (id) VALUES (${TENANT}) ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO namespaces (tenant_id, name) VALUES (${TENANT}, 'default') ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO projects (tenant_id, project_id) VALUES (${TENANT}, ${pid}) ON CONFLICT DO NOTHING`;
    await tx`INSERT INTO project_assignments (tenant_id, project_id, namespace, assigned_by)
             VALUES (${TENANT}, ${pid}, 'default', 'load-seed') ON CONFLICT DO NOTHING`;
  });
  const now = Date.now();
  for (let done = 0; done < size; done += BATCH) {
    const n = Math.min(BATCH, size - done);
    const clusters = Array.from({ length: n }, () =>
      Math.floor(r() * CLUSTERS),
    );
    const titles = clusters.map((c, i) => `${text(c, 4, r)} ${done + i}`);
    const contents = clusters.map((c) => text(c, 40, r));
    const created = clusters.map((_, i) =>
      new Date(now - (size - done - i) * 60_000).toISOString(),
    );
    const vectors = clusters.map((c) => vector(c, r));
    await owner.begin(async (tx) => {
      await tx.unsafe(SCOPE_SQL);
      const ids = await tx`
        INSERT INTO observations (tenant_id, project_id, uid, session_id, type, title, content,
                                  author, visibility, created_at)
        SELECT ${TENANT}, ${pid}, gen_random_uuid(), 'load', 'discovery', t, c, 'load-seed', 'team', at
        FROM unnest(${tx.array(titles, "TEXT")}::text[], ${tx.array(contents, "TEXT")}::text[],
                    ${tx.array(created, "TEXT")}::timestamptz[]) WITH ORDINALITY AS u(t, c, at, ord)
        ORDER BY ord
        RETURNING id`;
      const idList = ids.map((x: { id: string }) => x.id);
      await tx`
        INSERT INTO observation_vectors (observation_id, model_id, chunk, tenant_id, project_id,
                                         author, visibility, dim, dtype, embedding)
        SELECT id, ${MODEL_KEY}, 0, ${TENANT}, ${pid}, 'load-seed', 'team', ${DIM},
               ${DEFAULT_MODEL.dtype}, e::halfvec
        FROM unnest(${tx.array(idList, "INT8")}::bigint[], ${tx.array(vectors, "TEXT")}::text[]) AS u(id, e)`;
      await tx`UPDATE projects SET row_count = row_count + ${n}, generation = generation + 1
               WHERE tenant_id = ${TENANT} AND project_id = ${pid}`;
    });
    if ((done / BATCH) % 10 === 0) console.error(`seed ${size}: ${done + n}`);
  }
  await owner.unsafe("ANALYZE observations; ANALYZE observation_vectors");
}

async function main() {
  const { values } = parseArgs({
    options: {
      "admin-url": { type: "string" },
      db: { type: "string", default: "sentinal_load" },
      sizes: { type: "string", default: "1000,10000,100000" },
      out: { type: "string" },
    },
  });
  const adminUrl = values["admin-url"];
  const out = values.out;
  if (!adminUrl || !out) {
    console.error(
      "usage: seed.ts --admin-url <superuser url> --out <dir> [--db name] [--sizes a,b]",
    );
    process.exit(2);
  }
  mkdirSync(out, { recursive: true });
  const ownerUrl = await ensureDatabase(adminUrl, values.db!);
  const owner = new SQL({ url: ownerUrl, max: 2 });
  try {
    await runMigrations(owner, { appRole: APP_ROLE });
    const sizes = values.sizes!.split(",").map(Number);
    for (const size of sizes) await seedProject(owner, size);
    const appUrl = new URL(ownerUrl);
    appUrl.username = APP_ROLE;
    appUrl.password = APP_PASSWORD;
    const tokensFile = join(out, "tokens.json");
    writeFileSync(tokensFile, JSON.stringify({ version: 1, tokens: [] }), {
      mode: 0o600,
    });
    const { token } = addToken(tokensFile, {
      id: "load",
      tenant: TENANT,
      subject: "load",
      scopes: ["knowledge:read", "knowledge:write"],
      namespaces: "*",
    });
    const seed = {
      ownerUrl,
      appUrl: appUrl.toString(),
      tokensFile,
      token,
      projects: Object.fromEntries(sizes.map((s) => [String(s), projectId(s)])),
      queries: queries(500),
    };
    writeFileSync(join(out, "seed.json"), JSON.stringify(seed, null, 2), {
      mode: 0o600,
    });
    console.error(`wrote ${join(out, "seed.json")}`);
  } finally {
    await owner.close();
  }
}

if (import.meta.main) await main();
