/**
 * `sentinal knowledge-server serve`: Postgres pool → role check (refuse
 * superuser / BYPASSRLS / table owner) → embedder warmed in the background
 * → embed queue (roles `all` and `embed`, started once the model is warm)
 * → `Bun.serve`.
 *
 * `stop()` stops the queue (finishing its batch), the listener, the
 * embedder and the pool, in that order. Callers exit only after it resolves:
 * exiting while ONNX is mid-inference is unsafe (Phase 2 spike).
 */
import { SQL } from "bun";
import type { Embedder } from "../../retrieval/index.js";
import { createAuthenticator } from "../auth/index.js";
import { createApp, type AppLog, type Readiness } from "./app.js";
import {
  requireDatabaseUrl,
  type ServerConfig,
  type ServerRole,
} from "./config.js";
import { createServerEmbedder } from "./embed/provider.js";
import { createEmbedQueue } from "./embed/queue.js";
import { checkAppRole, migrationStatus } from "./storage/pg/migrate.js";
import { errorText } from "./redact.js";
import { createPgStorage } from "./storage/pg/storage.js";

export function parseBind(
  bind: string,
  defaultPort: number,
): { hostname: string; port: number } {
  const v6 = /^\[([^\]]+)\](?::(\d+))?$/.exec(bind);
  if (v6)
    return { hostname: v6[1]!, port: v6[2] ? Number(v6[2]) : defaultPort };
  const hp = /^([^:]+):(\d+)$/.exec(bind);
  if (hp) return { hostname: hp[1]!, port: Number(hp[2]) };
  return { hostname: bind, port: defaultPort };
}

type Fetch = (
  req: Request,
  server?: { requestIP(req: Request): { address: string } | null },
) => Promise<Response>;

const HEALTH = new Set(["/healthz", "/readyz"]);

/** The `embed` role serves only `/healthz` and `/readyz`. */
export function roleFetch(role: ServerRole, inner: Fetch): Fetch {
  if (role !== "embed") return inner;
  return async (req, server) =>
    HEALTH.has(new URL(req.url).pathname)
      ? inner(req, server)
      : Response.json({ error: "NOT_FOUND" }, { status: 404 });
}

export function createReadiness(c: {
  ping: () => Promise<boolean>;
  migrations: () => Promise<{ applied: number; latest: number }>;
  role: { ok: boolean };
  modelReady: () => boolean;
}): () => Promise<Readiness> {
  return async () => {
    const db = await c.ping().catch(() => false);
    const migrations = db
      ? await c
          .migrations()
          .then((m) => m.applied === m.latest)
          .catch(() => false)
      : false;
    const checks = { db, migrations, role: c.role.ok, model: c.modelReady() };
    return { ok: Object.values(checks).every(Boolean), checks };
  };
}

export interface StartOptions {
  version: string;
  log?: AppLog;
  /** Override the model (tests). */
  embedder?: Embedder;
}

export interface StartedServer {
  url: string;
  stop(): Promise<void>;
}

export async function startServer(
  cfg: ServerConfig,
  opts: StartOptions,
): Promise<StartedServer> {
  const log: AppLog = opts.log ?? (() => {});
  const sql = new SQL({
    url: requireDatabaseUrl(cfg, "serve"),
    max: cfg.dbMax,
    prepare: cfg.dbPrepare,
  });
  const role = await checkAppRole(sql).catch(async (e) => {
    await sql.close();
    throw new Error(`cannot reach the database: ${errorText(e)}`);
  });
  if (!role.ok) {
    await sql.close();
    throw new Error(`refusing to serve: ${role.reasons.join("; ")}`);
  }

  const embedder =
    opts.embedder ??
    createServerEmbedder({
      cacheDir: cfg.modelCache,
      localModelPath: cfg.modelPath,
      offline: cfg.modelOffline,
    });
  const storage = createPgStorage(sql, {
    exactMaxRows: cfg.exactMaxRows,
    efSearch: cfg.efSearch,
    modelId: embedder.modelKey,
  });
  const queue =
    cfg.role === "api"
      ? null
      : createEmbedQueue({
          storage,
          embedder,
          pollMs: cfg.embedPollMs,
          log: (m) => log("warn", m),
        });
  let warm = false;
  let stopping = false;
  const warmup = embedder
    .warmup()
    .then(({ loadMs }) => {
      warm = true;
      log("info", "embedder ready", { model: embedder.modelKey, loadMs });
      if (!stopping) queue?.start();
    })
    .catch((e) =>
      log("error", "embedder failed to load", {
        error: errorText(e),
      }),
    );

  const auth = createAuthenticator({ ...cfg.auth, log });
  const app = createApp({
    storage,
    embedder: () => (warm ? embedder : null),
    authenticate: (req, ctx) => auth.authenticate(req, ctx),
    readiness: createReadiness({
      ping: () => storage.ping(),
      migrations: () => migrationStatus(sql),
      role,
      modelReady: () => warm,
    }),
    queue: queue ?? undefined,
    config: {
      serverVersion: opts.version,
      exactMaxRows: cfg.exactMaxRows,
      locateRatePerMin: cfg.locateRate,
      model: {
        id: embedder.id,
        dim: embedder.dim,
        dtype: embedder.dtype,
        modelKey: embedder.modelKey,
      },
    },
    log,
  });
  const fetch = roleFetch(cfg.role, app.fetch);
  const { hostname, port } = parseBind(cfg.auth.bind ?? "127.0.0.1", cfg.port);
  const server = Bun.serve({
    hostname,
    port,
    fetch: (req, srv) => fetch(req, srv),
  });
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  const url = `http://${host}:${server.port}`;
  log("info", "knowledge server listening", { url, role: cfg.role });

  return {
    url,
    async stop() {
      stopping = true;
      await queue?.stop();
      await server.stop();
      await warmup;
      await embedder.close();
      await sql.close();
    },
  };
}
