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
import { ROLE_NAME_RE } from "./storage/pg/migrate.js";

export type ServerRole = "all" | "api" | "embed";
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
  locateRate: number;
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
  const appRole = get("APP_ROLE") ?? "sentinal_app";
  if (!ROLE_NAME_RE.test(appRole)) {
    throw new Error(`${name("APP_ROLE")} must match ${ROLE_NAME_RE.source}`);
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
    locateRate: int("LOCATE_RATE", 30, 1, 100_000),
    auth: loadAuthConfig(env),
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
