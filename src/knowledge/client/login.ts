/**
 * `sentinal knowledge login` / `logout` (Phase 6, Deviation 8): the OAuth 2.0
 * device authorization grant (RFC 8628) against the server's CONFIGURED
 * issuer only (D8), and the login token store.
 *
 * - Discovery: `<issuer>/.well-known/openid-configuration`; its `issuer` must
 *   equal the configured one, and every endpoint must be https (http only on
 *   loopback) on the issuer's host or one the user listed in
 *   `oidc.endpointHosts` (`endpointAllowed`) — a document cannot redirect the
 *   flow, or the refresh token, anywhere else.
 * - Polling: `authorization_pending` waits, `slow_down` adds 5 s,
 *   `expired_token` / `access_denied` fail with a message naming only the
 *   error code. Only the verification URI and user code are printed.
 * - Store: `$SENTINAL_HOME/knowledge-tokens/<name>.json`, written atomically
 *   (tmp + rename), file 0600, directory 0700. `identity` = `issuer|sub|tenant`
 *   from the (unverified) id_token — a label for the binding scope, never an
 *   authority; `loginId` is new on every login. Tokens are never logged.
 */
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";
import { isAllowedServerUrl } from "../protocol/client-config.js";
import {
  endpointAllowed,
  type BearerMode,
  type OidcConfig,
} from "./login-config.js";
import { loginStorePath } from "./token.js";

export type LoginFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export class LoginError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LoginError";
  }
}

export interface LoginStore {
  accessToken: string;
  expiresAt?: number;
  refreshToken?: string;
  tokenEndpoint: string;
  clientId: string;
  issuer: string;
  identity?: string;
  loginId: string;
  /** `id_token`: `accessToken` holds the id_token (`oidc.bearer`). Absent = access token. */
  bearer?: "id_token";
}

/** `{client_secret}` for the token/revocation endpoints when configured. */
export function clientAuth(oidc: OidcConfig): Record<string, string> {
  return oidc.clientSecret ? { client_secret: oidc.clientSecret.reveal() } : {};
}

interface Discovery {
  issuer: string;
  device_authorization_endpoint?: string;
  token_endpoint: string;
  revocation_endpoint?: string;
}

const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";
const CALL_TIMEOUT_MS = 15_000;
const trim = (u: string) => u.replace(/\/+$/, "");

async function call(
  fetch: LoginFetch,
  url: string,
  form?: Record<string, string>,
): Promise<{ status: number; body: Record<string, unknown> }> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: form ? "POST" : "GET",
      headers: form
        ? {
            "content-type": "application/x-www-form-urlencoded",
            accept: "application/json",
          }
        : { accept: "application/json" },
      ...(form ? { body: new URLSearchParams(form).toString() } : {}),
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
  } catch {
    throw new LoginError(`cannot reach ${originOf(url) ?? url}`);
  }
  let body: Record<string, unknown> = {};
  try {
    const v = (await res.json()) as unknown;
    if (v && typeof v === "object") body = v as Record<string, unknown>;
  } catch {
    /* empty or non-JSON */
  }
  return { status: res.status, body };
}

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

const hostOf = (url: string) => {
  try {
    return new URL(url).host.toLowerCase();
  } catch {
    return null;
  }
};

const str = (v: unknown) => (typeof v === "string" && v !== "" ? v : null);

/** The issuer's discovery document, validated against the configured issuer. */
export async function discover(
  fetch: LoginFetch,
  issuer: string,
  endpointHosts: readonly string[] = [],
): Promise<Discovery> {
  if (!hostOf(issuer)) {
    throw new LoginError(`oidc.issuer is not a valid URL: ${issuer}`);
  }
  const r = await call(fetch, `${issuer}/.well-known/openid-configuration`);
  if (r.status !== 200) {
    throw new LoginError(`discovery failed at ${issuer} (HTTP ${r.status})`);
  }
  const iss = str(r.body.issuer);
  if (!iss || trim(iss) !== trim(issuer)) {
    throw new LoginError(
      `discovery document names another issuer (expected ${issuer})`,
    );
  }
  const doc: Discovery = {
    issuer: trim(iss),
    token_endpoint: str(r.body.token_endpoint) ?? "",
    ...(str(r.body.device_authorization_endpoint)
      ? {
          device_authorization_endpoint: str(
            r.body.device_authorization_endpoint,
          )!,
        }
      : {}),
    ...(str(r.body.revocation_endpoint)
      ? { revocation_endpoint: str(r.body.revocation_endpoint)! }
      : {}),
  };
  for (const u of [
    doc.token_endpoint,
    doc.device_authorization_endpoint,
    doc.revocation_endpoint,
  ]) {
    if (u !== undefined && !isAllowedServerUrl(u)) {
      throw new LoginError(
        "discovery endpoints must be https (http only on loopback)",
      );
    }
    // Kept separate from endpointAllowed (which checks https too) for the
    // distinct message; do not drop the host check below.
    // D8: tokens go to the configured issuer's host, or a host the user
    // listed — any other host would receive the refresh token on every refresh.
    if (u !== undefined && !endpointAllowed(u, issuer, endpointHosts)) {
      throw new LoginError(
        `discovery endpoint ${originOf(u) ?? u} is not on the issuer's host (${hostOf(issuer)}) or in oidc.endpointHosts; refusing to send tokens there`,
      );
    }
  }
  return doc;
}

/** A JWT's (unverified) claims, else null. */
function claimsOf(token: string): Record<string, unknown> | null {
  try {
    const part = token.split(".")[1];
    if (!part) return null;
    const c = JSON.parse(Buffer.from(part, "base64url").toString()) as unknown;
    return c && typeof c === "object" ? (c as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** `issuer|sub|tenant` from an id_token's (unverified) claims, else null. */
export function identityFromIdToken(
  token: string,
  tenantClaim: string,
): string | null {
  const c = claimsOf(token);
  if (!c) return null;
  const iss = str(c.iss);
  const sub = str(c.sub);
  if (!iss || !sub) return null;
  const t = c[tenantClaim];
  const tenant = typeof t === "string" || typeof t === "number" ? t : "";
  return `${iss}|${sub}|${tenant}`;
}

export function readLoginStore(home: string, name: string): LoginStore | null {
  try {
    const v = JSON.parse(
      readFileSync(loginStorePath(home, name), "utf-8"),
    ) as LoginStore;
    return v && typeof v.accessToken === "string" ? v : null;
  } catch {
    return null;
  }
}

/** Atomic write: tmp (0600) + rename, directory 0700. */
export function writeLoginStore(
  home: string,
  name: string,
  store: LoginStore,
): string {
  const path = loginStorePath(home, name);
  const dir = dirname(path);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(store, null, 2) + "\n", { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
  return path;
}

/** The bearer and its expiry (ms) from a token response, per `bearer` mode. */
function bearerOf(
  body: Record<string, unknown>,
  now: number,
  bearer: BearerMode,
): { token: string; expiresAt?: number } | null {
  if (bearer === "id_token") {
    const token = str(body.id_token);
    const exp = token ? Number(claimsOf(token)?.exp) : NaN;
    // exp is seconds since the epoch; a bearer without one cannot expire safely.
    if (!token || !Number.isFinite(exp) || exp <= 0) return null;
    return { token, expiresAt: exp * 1000 };
  }
  const token = str(body.access_token);
  if (!token) return null;
  const exp = Number(body.expires_in);
  return Number.isFinite(exp) && exp > 0
    ? { token, expiresAt: now + exp * 1000 }
    : { token };
}

/** The token response → a store, carrying `keep` (identity/loginId on refresh). */
export function storeFromTokens(
  body: Record<string, unknown>,
  base: { tokenEndpoint: string; clientId: string; issuer: string },
  now: number,
  keep: { identity?: string; loginId: string; refreshToken?: string },
  bearer: BearerMode = "access_token",
): LoginStore | null {
  const b = bearerOf(body, now, bearer);
  if (!b) return null;
  const refreshToken = str(body.refresh_token) ?? keep.refreshToken;
  return {
    accessToken: b.token,
    ...(b.expiresAt !== undefined ? { expiresAt: b.expiresAt } : {}),
    ...(refreshToken ? { refreshToken } : {}),
    ...base,
    ...(keep.identity ? { identity: keep.identity } : {}),
    loginId: keep.loginId,
    ...(bearer === "id_token" ? { bearer } : {}),
  };
}

export interface DeviceLoginOptions {
  server: { name: string };
  oidc: OidcConfig;
  home: string;
  fetch?: LoginFetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  print: (line: string) => void;
}

/** Run the device flow and write the store. Throws `LoginError`. */
export async function deviceLogin(
  o: DeviceLoginOptions,
): Promise<{ path: string; expiresAt?: number; identity?: string }> {
  const fetch = o.fetch ?? ((i, init) => globalThis.fetch(i, init));
  const now = o.now ?? Date.now;
  const sleep =
    o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const doc = await discover(fetch, o.oidc.issuer, o.oidc.endpointHosts);
  if (!doc.device_authorization_endpoint || !doc.token_endpoint) {
    throw new LoginError(
      `${o.oidc.issuer} does not support the device authorization grant`,
    );
  }
  const auth = await call(fetch, doc.device_authorization_endpoint, {
    client_id: o.oidc.clientId,
    scope: o.oidc.scope,
    ...(o.oidc.audience ? { audience: o.oidc.audience } : {}),
  });
  const deviceCode = str(auth.body.device_code);
  const userCode = str(auth.body.user_code);
  // Google names the field `verification_url` (pre-RFC 8628 draft).
  const verify =
    str(auth.body.verification_uri) ?? str(auth.body.verification_url);
  if (auth.status !== 200 || !deviceCode || !userCode || !verify) {
    throw new LoginError(
      `device authorization refused (${str(auth.body.error) ?? `HTTP ${auth.status}`})`,
    );
  }
  o.print(`Open ${verify} and enter the code: ${userCode}`);
  const complete = str(auth.body.verification_uri_complete);
  if (complete) o.print(`(or open ${complete})`);
  const expiresIn = Number(auth.body.expires_in) || 600;
  const deadline = now() + expiresIn * 1000;
  let interval = Math.max(1, Number(auth.body.interval) || 5) * 1000;
  for (;;) {
    if (now() >= deadline) {
      throw new LoginError("the device code expired before it was approved");
    }
    await sleep(interval);
    const t = await call(fetch, doc.token_endpoint, {
      grant_type: DEVICE_GRANT,
      device_code: deviceCode,
      client_id: o.oidc.clientId,
      ...clientAuth(o.oidc),
    });
    if (t.status === 200) {
      const idt = str(t.body.id_token);
      const identity = idt
        ? (identityFromIdToken(idt, o.oidc.tenantClaim) ?? undefined)
        : undefined;
      const store = storeFromTokens(
        t.body,
        {
          tokenEndpoint: doc.token_endpoint,
          clientId: o.oidc.clientId,
          issuer: doc.issuer,
        },
        now(),
        { identity, loginId: randomUUID() },
        o.oidc.bearer,
      );
      if (!store)
        throw new LoginError(
          o.oidc.bearer === "id_token"
            ? "the token response has no id_token (oidc.bearer is id_token)"
            : "the token response has no access token",
        );
      const path = writeLoginStore(o.home, o.server.name, store);
      return { path, expiresAt: store.expiresAt, identity };
    }
    const err = str(t.body.error);
    if (err === "authorization_pending") continue;
    if (err === "slow_down") {
      interval += 5000;
      continue;
    }
    if (err === "expired_token") {
      throw new LoginError("the device code expired before it was approved");
    }
    if (err === "access_denied") {
      throw new LoginError("the login was denied");
    }
    throw new LoginError(`login failed (${err ?? `HTTP ${t.status}`})`);
  }
}

/** Remove the store; revoke its refresh token best-effort (RFC 7009). */
export async function logout(o: {
  home: string;
  name: string;
  oidc?: OidcConfig | null;
  fetch?: LoginFetch;
}): Promise<{ removed: boolean; revoked: boolean }> {
  const store = readLoginStore(o.home, o.name);
  const path = loginStorePath(o.home, o.name);
  let revoked = false;
  if (store?.refreshToken && o.oidc) {
    const fetch = o.fetch ?? ((i, init) => globalThis.fetch(i, init));
    try {
      const doc = await discover(fetch, o.oidc.issuer, o.oidc.endpointHosts);
      if (doc.revocation_endpoint) {
        const r = await call(fetch, doc.revocation_endpoint, {
          token: store.refreshToken,
          token_type_hint: "refresh_token",
          client_id: o.oidc.clientId,
          // RFC 7009 §2.1: a confidential client authenticates here too.
          ...clientAuth(o.oidc),
        });
        revoked = r.status === 200;
      }
    } catch {
      /* best-effort */
    }
  }
  let removed: boolean;
  try {
    readFileSync(path);
    rmSync(path, { force: true });
    removed = true;
  } catch {
    removed = false;
  }
  return { removed, revoked };
}
