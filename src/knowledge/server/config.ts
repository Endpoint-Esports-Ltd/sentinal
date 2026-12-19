/**
 * Server configuration from `SENTINAL_KNOWLEDGE_SERVER_*` (table in the
 * Phase 2 plan). Errors name the variable and never echo its value; the
 * database URLs are redacted from the config's JSON form so a logged config
 * cannot leak credentials.
 */
import { join } from "node:path";
import {
  AUTH_ENV_PREFIX,
  loadAuthConfig,
  type LoadedAuthConfig,
} from "../auth/index.js";
import { getSentinalHome } from "../../memory/db-path.js";
import { parseCanaryTargets, type CanaryTarget } from "./canary-schedule.js";
import { ROLE_NAME_RE } from "./storage/pg/migrate.js";
import { loadSubjectGrants } from "./subject-grants.js";

export type ServerRole = "all" | "api" | "embed";
export type MetricsMode = "loopback" | "public" | "off";
export const METRICS_MODES: readonly MetricsMode[] = [
  "loopback",
  "public",
  "off",
];
export const SERVER_ROLES: readonly ServerRole[] = ["all", "api", "embed"];

export interface ServerConfig {
  databaseUrl?: string;
  migrateDatabaseUrl?: string;
  appRole: string;
  port: number;
  dbMax: number;
  dbPrepare: boolean;
  role: ServerRole;
  embedPollMs: number;
  modelCache: string;
  modelPath?: string;
  modelOffline: boolean;
  exactMaxRows: number;
  efSearch: number;
  /** `work_mem` (MB) for search transactions; 0 = the Postgres default. */
  searchWorkMemMb: number;
  /** Rows from which search prunes common terms (MaxScore); 0 = never. */
  pruneMinRows: number;
  locateRate: number;
  /** Requests per minute per (tenant, subject), per replica; 0 = off. */
  ratePerMin: number;
  /** Failed authentications per minute per address, per replica; 0 = off. */
  authFailPerMin: number;
  /** In-flight request drain budget on stop. */
  drainMs: number;
  /** ONNX intra-op threads for the embedder (default 1); 0 = the runtime default. */
  embedThreads: number;
  /** Result-cache entries (0 = off) and TTL. */
  cacheMax: number;
  cacheTtlMs: number;
  /** Standby wait for `x-sentinal-min-lsn`. */
  lsnWaitMs: number;
  /** Bound on a write request (503 `WRITE_TIMEOUT`). */
  writeTimeoutMs: number;
  /** `/metrics` access: loopback (default) | public | off. */
  metrics: MetricsMode;
  /** In-process recall canary period; 0 (default) = off. */
  canaryIntervalMs: number;
  /** `tenant/projectId` pairs the interval canary checks. */
  canaryTargets: CanaryTarget[];
  auth: LoadedAuthConfig;
  /** The JSON form with database URLs redacted (safe to log). */
  toJSON(): Record<string, unknown>;
}

type Env = Record<string, string | undefined>;

export function loadServerConfig(env: Env = process.env): ServerConfig {
  const name = (k: string) => AUTH_ENV_PREFIX + k;
  const get = (k: string) => {
    const v = env[name(k)]?.trim();
    return v ? v : undefined;
  };
  const int = (k: string, def: number, min: number, max: number) => {
    const raw = get(k);
    if (raw === undefined) return def;
    const n = /^\d+$/.test(raw) ? Number(raw) : NaN;
    if (!(n >= min && n <= max)) {
      throw new Error(`${name(k)} must be an integer from ${min} to ${max}`);
    }
    return n;
  };
  const bool = (k: string, def: boolean) => {
    const raw = get(k)?.toLowerCase();
    if (raw === undefined) return def;
    if (["true", "1", "yes", "on"].includes(raw)) return true;
    if (["false", "0", "no", "off"].includes(raw)) return false;
    throw new Error(`${name(k)} must be true or false`);
  };
  const role = (get("ROLE") ?? "all") as ServerRole;
  if (!SERVER_ROLES.includes(role)) {
    throw new Error(
      `${name("ROLE")} must be one of ${SERVER_ROLES.join(", ")}`,
    );
  }
  const metrics = (get("METRICS") ?? "loopback") as MetricsMode;
  if (!METRICS_MODES.includes(metrics)) {
    throw new Error(
      `${name("METRICS")} must be one of ${METRICS_MODES.join(", ")}`,
    );
  }
  let canaryTargets: CanaryTarget[];
  try {
    canaryTargets = parseCanaryTargets(get("CANARY_TARGETS") ?? "");
  } catch {
    throw new Error(
      `${name("CANARY_TARGETS")} must be a comma list of <tenant>/<projectId>`,
    );
  }
  const canaryIntervalMs = int("CANARY_INTERVAL_MS", 0, 0, 7 * 86_400_000);
  if (canaryIntervalMs > 0 && canaryTargets.length === 0) {
    throw new Error(
      `${name("CANARY_TARGETS")} is required when ${name("CANARY_INTERVAL_MS")} > 0`,
    );
  }
  const appRole = get("APP_ROLE") ?? "sentinal_app";
  if (!ROLE_NAME_RE.test(appRole)) {
    throw new Error(`${name("APP_ROLE")} must match ${ROLE_NAME_RE.source}`);
  }
  const auth = loadAuthConfig(env);
  const grantsFile = get("OIDC_SUBJECT_GRANTS_FILE");
  if (grantsFile) {
    if (!auth.oidc) {
      throw new Error(`${name("OIDC_SUBJECT_GRANTS_FILE")} requires AUTH=oidc`);
    }
    // Read once; the error names the path, never the content.
    auth.oidc.mapping = {
      ...auth.oidc.mapping,
      resolveGrants: loadSubjectGrants(grantsFile),
    };
  }
  const home = env.SENTINAL_HOME?.trim() || getSentinalHome();
  const cfg: ServerConfig = {
    databaseUrl: get("DATABASE_URL"),
    migrateDatabaseUrl: get("MIGRATE_DATABASE_URL"),
    appRole,
    port: int("PORT", 7433, 0, 65_535),
    dbMax: int("DB_MAX", 10, 1, 1000),
    dbPrepare: bool("DB_PREPARE", true),
    role,
    embedPollMs: int("EMBED_POLL_MS", 500, 10, 3_600_000),
    modelCache: get("MODEL_CACHE") ?? join(home, "models"),
    modelPath: get("MODEL_PATH"),
    modelOffline: bool("MODEL_OFFLINE", false),
    exactMaxRows: int("VECTOR_EXACT_MAX_ROWS", 30_000, 0, 1_000_000_000),
    efSearch: int("EF_SEARCH", 150, 1, 1000),
    searchWorkMemMb: int("SEARCH_WORK_MEM_MB", 8, 0, 1024),
    pruneMinRows: int("PRUNE_MIN_ROWS", 30_000, 0, 1_000_000_000),
    locateRate: int("LOCATE_RATE", 30, 1, 100_000),
    ratePerMin: int("RATE_PER_MIN", 600, 0, 1_000_000),
    authFailPerMin: int("AUTH_FAIL_PER_MIN", 60, 0, 1_000_000),
    drainMs: int("DRAIN_MS", 10_000, 0, 600_000),
    embedThreads: int("EMBED_THREADS", 1, 0, 256),
    cacheMax: int("CACHE_MAX", 2000, 0, 1_000_000),
    cacheTtlMs: int("CACHE_TTL_MS", 60_000, 0, 3_600_000),
    lsnWaitMs: int("LSN_WAIT_MS", 1000, 0, 60_000),
    writeTimeoutMs: int("WRITE_TIMEOUT_MS", 30_000, 100, 600_000),
    metrics,
    canaryIntervalMs,
    canaryTargets,
    auth,
    // Bun ignores a non-enumerable toJSON (1.3.10), so this is a plain method.
    toJSON() {
      const { toJSON: _t, ...rest } = cfg;
      return {
        ...rest,
        databaseUrl: cfg.databaseUrl ? "[REDACTED]" : undefined,
        migrateDatabaseUrl: cfg.migrateDatabaseUrl ? "[REDACTED]" : undefined,
      };
    },
  };
  return cfg;
}

/** The URL a command connects with; throws naming the variable when unset. */
export function requireDatabaseUrl(
  cfg: ServerConfig,
  command: "serve" | "migrate",
): string {
  if (command === "serve") {
    if (!cfg.databaseUrl) {
      throw new Error(`${AUTH_ENV_PREFIX}DATABASE_URL is required for serve`);
    }
    return cfg.databaseUrl;
  }
  const url = cfg.migrateDatabaseUrl ?? cfg.databaseUrl;
  if (!url) {
    throw new Error(
      `${AUTH_ENV_PREFIX}MIGRATE_DATABASE_URL (or ${AUTH_ENV_PREFIX}DATABASE_URL) is required for migrate`,
    );
  }
  return url;
}
