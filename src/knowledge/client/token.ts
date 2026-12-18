/**
 * Bearer token sources for a knowledge server route (D5/D10):
 * `token` (inline), `tokenEnv`, `tokenFile`, or `login: true` — the login
 * store `$SENTINAL_HOME/knowledge-tokens/<server>.json`
 * (`{accessToken, expiresAt?}`) that Phase 6's `sentinal knowledge login`
 * writes with mode 0600.
 *
 * ⛔ Error messages never contain a token or a token file's content.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Env, FileReader, ServerConfig } from "./config.js";

export interface BearerDeps {
  env: Env;
  readFile: FileReader;
  /** `$SENTINAL_HOME` (see `configHome`). */
  home: string;
  now: () => number;
}

export interface BearerResult {
  token: string | null;
  error?: string;
}

/** Where `sentinal knowledge login` stores the route's token. */
export function loginStorePath(home: string, serverName: string): string {
  return join(home, "knowledge-tokens", `${serverName}.json`);
}

function safeRead(readFile: FileReader, path: string): string | null {
  try {
    return readFile(path);
  } catch {
    return null;
  }
}

/** The bearer for `server`, or `null` (no credential / unavailable). */
export function bearerFor(
  server: Pick<
    ServerConfig,
    "name" | "token" | "tokenEnv" | "tokenFile" | "login"
  >,
  deps: BearerDeps,
): BearerResult {
  if (server.token) return { token: server.token };
  if (server.tokenEnv) {
    const v = deps.env[server.tokenEnv]?.trim();
    return v
      ? { token: v }
      : {
          token: null,
          error: `${server.name}: environment variable ${server.tokenEnv} is not set`,
        };
  }
  if (server.tokenFile) {
    const v = safeRead(deps.readFile, server.tokenFile)?.trim();
    return v
      ? { token: v }
      : {
          token: null,
          error: `${server.name}: token file ${server.tokenFile} is missing or empty`,
        };
  }
  if (server.login) {
    const path = loginStorePath(deps.home, server.name);
    const raw = safeRead(deps.readFile, path);
    if (raw === null) {
      return {
        token: null,
        error: `${server.name}: not logged in (run sentinal knowledge login)`,
      };
    }
    try {
      const v = JSON.parse(raw) as {
        accessToken?: unknown;
        expiresAt?: unknown;
      };
      if (typeof v.accessToken !== "string" || v.accessToken === "") {
        throw new Error("no accessToken");
      }
      if (typeof v.expiresAt === "number" && v.expiresAt <= deps.now()) {
        return {
          token: null,
          error: `${server.name}: login token expired (run sentinal knowledge login)`,
        };
      }
      return { token: v.accessToken };
    } catch {
      return {
        token: null,
        error: `${server.name}: login store ${path} is unreadable`,
      };
    }
  }
  return { token: null };
}

/**
 * What stands for the principal in its scope (Phase 6, security
 * carry-over): the bearer, except for a `login` server whose store names a
 * login identity — `issuer|sub|tenant` from the id_token, else the `loginId`
 * of that login. An OIDC refresh rotates the access token but not the
 * identity, so handles, cache rows and outbox bindings survive it; a login
 * as another user or tenant changes it.
 */
export function scopeSubject(
  server: Pick<
    ServerConfig,
    "name" | "token" | "tokenEnv" | "tokenFile" | "login"
  >,
  deps: BearerDeps,
): string | null {
  const bearer = bearerFor(server, deps).token;
  if (!server.login || server.token || server.tokenEnv || server.tokenFile) {
    return bearer;
  }
  if (bearer === null) return null;
  const raw = safeRead(deps.readFile, loginStorePath(deps.home, server.name));
  try {
    const v = JSON.parse(raw ?? "") as {
      identity?: unknown;
      loginId?: unknown;
    };
    if (typeof v.identity === "string" && v.identity !== "") {
      return `login:${v.identity}`;
    }
    if (typeof v.loginId === "string" && v.loginId !== "") {
      return `login:${v.loginId}`;
    }
  } catch {
    /* fall back to the bearer */
  }
  return bearer;
}

/**
 * The cache scope of a principal on a server: the client cannot see its
 * tenant or subject, so the bearer stands in for them. Switching token or
 * server switches the scope, so another principal's cached rows never show.
 */
export function principalScope(url: string, bearer: string | null): string {
  return createHash("sha256")
    .update(`${url}\n${bearer ?? ""}`)
    .digest("hex")
    .slice(0, 32);
}
