/**
 * `authenticate(req, ctx?)` composed from the configured modes (master D5):
 *
 * 1. No `Authorization` header → the local principal when `none` is enabled
 *    (loopback only), else 401 with a bare `Bearer` challenge.
 * 2. Anything but `Bearer <token>` → 401 `invalid_request`. Over 8 KiB → 401.
 * 3. `tokens`: a static-token match wins. An unmatched `skt_` value is final —
 *    it is never sent to the IdP.
 * 4. `oidc`: a JWT-shaped token is verified locally (discovery → JWKS); its
 *    failure is final, it is never introspected. Any other value goes to
 *    RFC 7662 introspection when client credentials are configured.
 * 5. Verified claims → `mapClaims` → `Principal`.
 *
 * A bad bearer never falls back to `none`. IdP outages are 503. Never throws;
 * never logs token material (only the mode and a reason).
 */
import {
  createDiscovery,
  type Discovery,
  type FetchLike,
} from "./discovery.js";
import {
  DEFAULT_CLAIM_MAPPING,
  mapClaims,
  type ClaimMapping,
} from "./claims.js";
import { createIntrospector, type Introspector } from "./introspection.js";
import { createJwksCache, type JwksCache } from "./jwks.js";
import { MAX_TOKEN_LENGTH, verifyJwt } from "./jws.js";
import { createNoneAuthenticator, type NoneAuthenticator } from "./none.js";
import {
  authFailure,
  isAuthFailure,
  type AuthContext,
  type AuthFailure,
  type AuthLogger,
  type Principal,
} from "./principal.js";
import {
  createTokenAuthenticator,
  type TokenAuthenticator,
  type TokensFileState,
} from "./tokens.js";
import { TOKEN_PREFIX } from "./tokens-file.js";

export type AuthMode = "none" | "tokens" | "oidc";

export interface OidcSettings {
  issuer: string;
  /** Extra `iss` values accepted on JWTs only (introspection stays exact). */
  issuerAliases?: string[];
  audience: string;
  /** Introspection client credentials; both or neither. */
  clientId?: string;
  clientSecret?: string;
  mapping?: ClaimMapping;
  clockSkewSec?: number;
  discoveryTtlMs?: number;
  jwksTtlMs?: number;
  jwksCooldownMs?: number;
  introspectionTtlMs?: number;
}

export interface AuthenticatorConfig {
  modes: AuthMode[];
  /** The server's bind address; required (and must be loopback) for `none`. */
  bind?: string;
  tokensFile?: string;
  tokensReloadIntervalMs?: number;
  oidc?: OidcSettings;
  fetch?: FetchLike;
  now?: () => number;
  log?: AuthLogger;
}

export interface Authenticator {
  authenticate(
    req: Request,
    ctx?: AuthContext,
  ): Promise<Principal | AuthFailure>;
  /** The static tokens file's state, or `null` when `tokens` is not enabled. */
  tokensFileState(): TokensFileState | null;
}

const BEARER_RE = /^Bearer +([^\s]+) *$/i;

interface OidcStack {
  discovery: Discovery;
  jwks: JwksCache;
  introspector: () => Promise<Introspector | null>;
  settings: OidcSettings;
}

function buildOidc(o: OidcSettings, cfg: AuthenticatorConfig): OidcStack {
  const fetchImpl = cfg.fetch ?? fetch;
  const discovery = createDiscovery({
    issuer: o.issuer,
    fetch: fetchImpl,
    now: cfg.now,
    ttlMs: o.discoveryTtlMs,
  });
  const jwks = createJwksCache({
    jwksUri: async () => (await discovery.get()).jwks_uri,
    fetch: fetchImpl,
    now: cfg.now,
    ttlMs: o.jwksTtlMs,
    cooldownMs: o.jwksCooldownMs,
  });
  let introspector: Introspector | null = null;
  return {
    discovery,
    jwks,
    settings: o,
    async introspector() {
      if (!o.clientId || !o.clientSecret) return null;
      if (!introspector) {
        const meta = await discovery.get();
        introspector = createIntrospector({
          endpoint: async () => (await discovery.get()).introspection_endpoint,
          clientId: o.clientId,
          clientSecret: o.clientSecret,
          issuer: meta.issuer,
          audience: o.audience,
          fetch: fetchImpl,
          now: cfg.now,
          ttlMs: o.introspectionTtlMs,
          clockSkewSec: o.clockSkewSec,
          log: cfg.log,
        });
      }
      return introspector;
    },
  };
}

const unavailable = () =>
  authFailure("identity provider unavailable", "temporarily_unavailable", 503);

export function createAuthenticator(
  config: AuthenticatorConfig,
): Authenticator {
  const modes = new Set(config.modes);
  const log = config.log ?? (() => {});

  let none: NoneAuthenticator | null = null;
  if (modes.has("none"))
    none = createNoneAuthenticator({ bind: config.bind ?? "" });

  let tokens: TokenAuthenticator | null = null;
  if (modes.has("tokens")) {
    if (!config.tokensFile)
      throw new Error("AUTH=tokens requires a tokens file");
    tokens = createTokenAuthenticator({
      path: config.tokensFile,
      reloadIntervalMs: config.tokensReloadIntervalMs,
      now: config.now,
      log,
    });
  }

  let oidc: OidcStack | null = null;
  if (modes.has("oidc")) {
    if (!config.oidc)
      throw new Error("AUTH=oidc requires oidc settings (issuer, audience)");
    oidc = buildOidc(config.oidc, config);
  }

  async function viaOidc(
    stack: OidcStack,
    token: string,
  ): Promise<Principal | AuthFailure> {
    const mapping = stack.settings.mapping ?? DEFAULT_CLAIM_MAPPING;
    // Any three-segment value is treated as a JWT: verified locally, never introspected.
    const jwtShaped = token.split(".").length === 3;
    let issuer: string;
    try {
      issuer = (await stack.discovery.get()).issuer;
    } catch {
      return unavailable();
    }
    if (jwtShaped) {
      const r = await verifyJwt(token, {
        getKeys: (h) => stack.jwks.getKeys(h),
        issuer,
        issuerAliases: stack.settings.issuerAliases,
        audience: stack.settings.audience,
        now: config.now,
        clockSkewSec: stack.settings.clockSkewSec,
      });
      if (!r.ok) return r.unavailable ? unavailable() : authFailure(r.reason);
      return mapClaims(r.claims, "jwt", mapping);
    }
    const introspector = await stack.introspector().catch(() => undefined);
    if (introspector === undefined) return unavailable();
    if (introspector === null) return authFailure("unsupported bearer token");
    const r = await introspector.introspect(token);
    if (!r.ok) return r;
    return mapClaims(r.claims, "introspection", mapping);
  }

  async function run(
    req: Request,
    ctx?: AuthContext,
  ): Promise<Principal | AuthFailure> {
    const header = req.headers.get("authorization");
    if (header === null) {
      if (none) return none.authenticate(req, ctx);
      return { ok: false, status: 401, description: "missing bearer token" };
    }
    if (header.length > MAX_TOKEN_LENGTH + 16)
      return authFailure("bearer token too long");
    const match = BEARER_RE.exec(header);
    if (!match)
      return authFailure("malformed Authorization header", "invalid_request");
    const token = match[1]!;

    if (tokens) {
      const r = await tokens.authenticate(token);
      if (r !== null) return r;
    }
    if (token.startsWith(TOKEN_PREFIX)) return authFailure("unknown token");
    if (oidc) return viaOidc(oidc, token);
    return authFailure("unknown token");
  }

  return {
    async authenticate(req, ctx) {
      let result: Principal | AuthFailure;
      try {
        result = await run(req, ctx);
      } catch {
        result = authFailure("authentication error");
      }
      if (isAuthFailure(result) && result.error !== undefined) {
        log(
          result.status === 503 ? "warn" : "info",
          "knowledge auth: request rejected",
          {
            status: result.status,
            error: result.error,
            reason: result.description,
          },
        );
      }
      return result;
    },
    tokensFileState: () => (tokens ? tokens.state() : null),
  };
}
