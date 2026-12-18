/**
 * The authenticated caller of the knowledge server — the master plan's
 * `Principal` contract (docs/plans/2026-12-18-distributed-knowledge-server.md,
 * "Cross-phase contracts"), plus the additive `grants` field approved in
 * Phase 3.
 *
 * ⛔ Callers must never authorize by reading the flat `scopes` / `namespaces`
 * fields directly — use `authorize()` / `can()` from `./authorize.js`. The flat
 * fields are kept fail-closed (they never over-grant), but they cannot express
 * per-namespace role grants, so reading them alone under-grants.
 */

export type Scope = "knowledge:read" | "knowledge:write" | "knowledge:admin";
export type Action = "read" | "write" | "admin";
export type AuthVia = "none" | "token" | "jwt" | "introspection";

export const ALL_SCOPES: readonly Scope[] = [
  "knowledge:read",
  "knowledge:write",
  "knowledge:admin",
];

/** Namespace names (master plan, "Namespace on the wire"). */
export const NAMESPACE_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
/** Portable project ids (master plan D6 / "Project key on the wire"). */
export const PROJECT_ID_RE = /^pid(1|1r|l)_[0-9a-f]{64}$/;

export interface Principal {
  tenantId: string;
  /**
   * Who is calling. Static tokens are `token:<name>`; OIDC subjects never start
   * with `token:` (rejected at mapping), so the two can never collide (D11 author).
   */
  subject: string;
  /** GLOBAL scopes only — they apply to `namespaces`. Never a union of `grants`. */
  scopes: Set<Scope>;
  /** Namespaces the global `scopes` apply to. */
  namespaces: "*" | Set<string>;
  /** Optional project-id allowlist, applied on top of every other check. */
  projects: "*" | Set<string>;
  via: AuthVia;
  /**
   * Per-namespace scopes (key `"*"` = every namespace), e.g. from the role
   * convention `knowledge:<namespace>:<action>`. Additive to the master contract.
   */
  grants?: ReadonlyMap<string, ReadonlySet<Scope>>;
}

export interface AuthFailure {
  ok: false;
  /** 503 only when the IdP could not be reached; 401 otherwise. */
  status: 401 | 503;
  /** RFC 6750 error code; absent when the request carried no credentials. */
  error?: "invalid_request" | "invalid_token" | "temporarily_unavailable";
  /** Human-readable reason. Never contains token material. */
  description: string;
}

export type AuthResult = Principal | AuthFailure;

/** Optional per-request context a server can pass to `authenticate`. */
export interface AuthContext {
  /** The TCP peer address (e.g. Bun `server.requestIP(req)?.address`). */
  remoteAddress?: string;
}

/** A logger callback. Implementations never receive token material. */
export type AuthLogger = (
  level: "info" | "warn" | "error",
  message: string,
  fields?: Record<string, unknown>,
) => void;

export function isAuthFailure(value: AuthResult): value is AuthFailure {
  return (value as AuthFailure).ok === false;
}

export function authFailure(
  description: string,
  error: AuthFailure["error"] = "invalid_token",
  status: AuthFailure["status"] = 401,
): AuthFailure {
  return error === undefined
    ? { ok: false, status, description }
    : { ok: false, status, error, description };
}

/** The principal of `AUTH=none` (loopback only): everything in the `default` tenant. */
export function localPrincipal(): Principal {
  return {
    tenantId: "default",
    subject: "local",
    scopes: new Set(ALL_SCOPES),
    namespaces: "*",
    projects: "*",
    via: "none",
  };
}
