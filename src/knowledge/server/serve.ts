/**
 * `sentinal knowledge-server serve`: Postgres pool → role check (refuse
 * superuser / BYPASSRLS / table owner) → embedder warmed in the background
 * → embed queue (roles `all` and `embed`, started once the model is warm)
 * → `Bun.serve`.
 *
 * `stop()` (Phase 4 drain): the listener stops accepting; requests already
 * in flight get ≤ `DRAIN_MS` to finish (then connections are closed); the
 * queue stops after its current document and RELEASES the rest of its
 * claimed batch (claimable at once by another replica); then the embedder
 * and the pool close. Callers exit only after it resolves: exiting while
 * ONNX is mid-inference is unsafe (Phase 2 spike).
 *
 * The listener refuses bodies above `LISTENER_MAX_BODY` before they are
 * buffered (the JSON parser's own limit is `MAX_BODY_BYTES`).
 */
import { SQL } from "bun";
import type { Embedder } from "../../retrieval/index.js";
import { createAuthenticator, type TokensFileState } from "../auth/index.js";
import { createApp, type AppLog, type Readiness } from "./app.js";
import {
  requireDatabaseUrl,
  type ServerConfig,
  type ServerRole,
} from "./config.js";
import { createServerEmbedder } from "./embed/provider.js";
import { createEmbedQueue } from "./embed/queue.js";
import { trackInFlight } from "./drain.js";
import { MAX_BODY_BYTES } from "./http.js";
import { runCanaryTargets, startCanaryInterval } from "./canary-schedule.js";
import { createServerMetrics } from "./metrics.js";
import { createPgWal } from "./storage/pg/wal.js";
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

const HEALTH = new Set(["/healthz", "/readyz", "/metrics"]);

/** The `embed` role serves only `/healthz`, `/readyz` and `/metrics`. */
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
  /** The tokens file state; null when the `tokens` mode is not configured. */
  tokensFile?: () => TokensFileState | null;
}): () => Promise<Readiness> {
  return async () => {
    const db = await c.ping().catch(() => false);
    const migrations = db
      ? await c
          .migrations()
          .then((m) => m.applied === m.latest)
          .catch(() => false)
      : false;
    const base = { db, migrations, role: c.role.ok, model: c.modelReady() };
    const ok = Object.values(base).every(Boolean);
    const tf = c.tokensFile?.() ?? null;
    if (!tf) return { ok, checks: base };
    const tokensFile = { ok: tf.ok, tokens: tf.tokens, loadedAt: tf.loadedAt };
    return { ok: ok && tf.ok, checks: { ...base, tokensFile } };
  };
}

/** Headroom above the JSON limit, so an oversized body still gets our 413/400. */
export const LISTENER_MAX_BODY = 2 * MAX_BODY_BYTES;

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
      threads: cfg.embedThreads,
    });
  const storage = createPgStorage(sql, {
    exactMaxRows: cfg.exactMaxRows,
    efSearch: cfg.efSearch,
    workMemMb: cfg.searchWorkMemMb,
    pruneMinRows: cfg.pruneMinRows,
    modelId: embedder.modelKey,
  });
  const metrics = createServerMetrics();
  const queue =
    cfg.role === "api"
      ? null
      : createEmbedQueue({
          storage,
          embedder,
          pollMs: cfg.embedPollMs,
          log: (m) => log("warn", m),
          metrics,
        });
  let warm = false;
  let stopping = false;
  let stopCanary = () => {};
  const warmup = embedder
    .warmup()
    .then(({ loadMs }) => {
      warm = true;
      log("info", "embedder ready", { model: embedder.modelKey, loadMs });
      if (stopping) return;
      queue?.start();
      stopCanary = startCanaryInterval(cfg.canaryIntervalMs, async () => {
        const r = await runCanaryTargets({
          storage,
          embedder,
          targets: cfg.canaryTargets,
          metrics,
          log,
        });
        if (!r.pass) {
          // Counts only: never project ids in logs or metrics.
          log("warn", "recall canary failed", {
            targets: r.results.length,
            failed: r.results.filter((x) => !("result" in x) || !x.result.pass)
              .length,
          });
        }
      });
    })
    .catch((e) =>
      log("error", "embedder failed to load", {
        error: errorText(e),
      }),
    );

  const auth = createAuthenticator({ ...cfg.auth, log });
  const tokensFile = () =>
    cfg.auth.modes.includes("tokens") ? auth.tokensFileState() : null;
  metrics.registry.collect(() => {
    const tf = tokensFile();
    if (!tf) return;
    metrics.tokensFileOk.set({}, tf.ok ? 1 : 0);
    metrics.tokensFileTokens.set({}, tf.tokens);
  });
  const app = createApp({
    storage,
    embedder: () => (warm ? embedder : null),
    authenticate: (req, ctx) => auth.authenticate(req, ctx),
    readiness: createReadiness({
      ping: () => storage.ping(),
      migrations: () => migrationStatus(sql),
      role,
      modelReady: () => warm,
      tokensFile,
    }),
    metrics,
    queue: queue ?? undefined,
    wal: createPgWal(sql),
    config: {
      serverVersion: opts.version,
      exactMaxRows: cfg.exactMaxRows,
      locateRatePerMin: cfg.locateRate,
      ratePerMin: cfg.ratePerMin,
      authFailPerMin: cfg.authFailPerMin,
      cacheMax: cfg.cacheMax,
      cacheTtlMs: cfg.cacheTtlMs,
      lsnWaitMs: cfg.lsnWaitMs,
      writeTimeoutMs: cfg.writeTimeoutMs,
      metricsMode: cfg.metrics,
      model: {
        id: embedder.id,
        dim: embedder.dim,
        dtype: embedder.dtype,
        modelKey: embedder.modelKey,
      },
    },
    log,
  });
  const inFlight = trackInFlight(roleFetch(cfg.role, app.fetch));
  const { hostname, port } = parseBind(cfg.auth.bind ?? "127.0.0.1", cfg.port);
  const server = Bun.serve({
    hostname,
    port,
    maxRequestBodySize: LISTENER_MAX_BODY,
    fetch: (req, srv) => inFlight.fetch(req, srv),
  });
  const host = hostname.includes(":") ? `[${hostname}]` : hostname;
  const url = `http://${host}:${server.port}`;
  log("info", "knowledge server listening", { url, role: cfg.role });

  return {
    url,
    async stop() {
      stopping = true;
      stopCanary();
      const closed = server.stop();
      const drained = await inFlight.drain(cfg.drainMs);
      if (!drained) {
        log("warn", "drain budget exceeded; closing connections", {
          inFlight: inFlight.inFlight(),
          drainMs: cfg.drainMs,
        });
        await server.stop(true);
      } else {
        // Idle keep-alives close at once; a stalled client is cut off.
        const done = await Promise.race([
          closed.then(() => true),
          Bun.sleep(cfg.drainMs).then(() => false),
        ]);
        if (!done) await server.stop(true);
      }
      await queue?.stop();
      await warmup;
      await embedder.close();
      await sql.close();
    },
  };
}
