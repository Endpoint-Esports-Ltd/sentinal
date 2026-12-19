/**
 * RFC 7662 token introspection for opaque bearer tokens (e.g. Zitadel PATs).
 *
 * - Client authentication: `client_secret_basic` (RFC 6749 §2.3.1 — id and
 *   secret are form-urlencoded before base64).
 * - Results are cached by the token's sha256 (never the token): active ones
 *   for min(`ttlMs`, exp − now), inactive ones for `negativeTtlMs`. Transport
 *   or HTTP errors are a 503 and are never cached. Concurrent lookups of one
 *   token share a request.
 * - When an audience is configured, `aud` is REQUIRED (a token the IdP issued
 *   for another application must not pass). A present `iss` must match.
 */
import { createHash } from "node:crypto";
import { fetchIdpJson, requireSecureUrl, type FetchLike } from "./discovery.js";
import { claimsProblem, type JwtClaims } from "./jws.js";
import { authFailure, type AuthFailure, type AuthLogger } from "./principal.js";

export interface IntrospectorOptions {
  /** The endpoint, or a resolver (e.g. discovery). `undefined` = not available. */
  endpoint: string | (() => Promise<string | undefined> | string | undefined);
  clientId: string;
  clientSecret: string;
  issuer?: string;
  audience?: string;
  fetch?: FetchLike;
  now?: () => number;
  ttlMs?: number;
  negativeTtlMs?: number;
  maxEntries?: number;
  clockSkewSec?: number;
  log?: AuthLogger;
}

export type IntrospectionResult = { ok: true; claims: JwtClaims } | AuthFailure;

export interface Introspector {
  introspect(token: string): Promise<IntrospectionResult>;
}

interface CacheEntry {
  result: IntrospectionResult;
  expiresAt: number;
}

const formEncode = (s: string) => encodeURIComponent(s).replace(/%20/g, "+");

export function createIntrospector(opts: IntrospectorOptions): Introspector {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? 60_000;
  const negativeTtl = opts.negativeTtlMs ?? 10_000;
  const max = opts.maxEntries ?? 10_000;
  const skew = opts.clockSkewSec ?? 60;
  const log = opts.log ?? (() => {});
  const basic = Buffer.from(
    `${formEncode(opts.clientId)}:${formEncode(opts.clientSecret)}`,
  ).toString("base64");
  const cache = new Map<string, CacheEntry>();
  const inflight = new Map<string, Promise<IntrospectionResult>>();
  let missingEndpointLogged = false;

  function remember(
    key: string,
    result: IntrospectionResult,
    expiresAt: number,
  ): void {
    cache.delete(key);
    cache.set(key, { result, expiresAt });
    while (cache.size > max) cache.delete(cache.keys().next().value as string);
  }

  async function endpointUrl(): Promise<URL | undefined> {
    const raw =
      typeof opts.endpoint === "string" ? opts.endpoint : await opts.endpoint();
    return raw === undefined
      ? undefined
      : requireSecureUrl(raw, "introspection_endpoint");
  }

  async function call(
    token: string,
    key: string,
  ): Promise<IntrospectionResult> {
    let body: unknown;
    try {
      const url = await endpointUrl();
      if (!url) {
        // A permanent misconfiguration, not an outage: client credentials are
        // set but the IdP advertises no introspection endpoint.
        if (!missingEndpointLogged) {
          missingEndpointLogged = true;
          log(
            "error",
            "knowledge auth: the identity provider advertises no introspection endpoint",
          );
        }
        return authFailure(
          "opaque tokens are not supported by the identity provider",
        );
      }
      ({ body } = await fetchIdpJson(opts.fetch ?? fetch, url, {
        method: "POST",
        headers: {
          "content-type": "application/x-www-form-urlencoded",
          authorization: `Basic ${basic}`,
        },
        body: `token=${formEncode(token)}&token_type_hint=access_token`,
      }));
    } catch (err) {
      log("error", "knowledge auth: token introspection failed", {
        reason: err instanceof Error ? err.message : "unknown error",
      });
      return authFailure(
        "token introspection unavailable",
        "temporarily_unavailable",
        503,
      );
    }
    const t = now();
    const claims = (body && typeof body === "object" ? body : {}) as JwtClaims;
    if (claims.active !== true) {
      const result = authFailure("token is not active");
      remember(key, result, t + negativeTtl);
      return result;
    }
    let problem: string | null = null;
    if (
      opts.issuer !== undefined &&
      claims.iss !== undefined &&
      claims.iss !== opts.issuer
    ) {
      problem = "issuer mismatch";
    }
    problem ??= claimsProblem(claims, {
      audience: opts.audience,
      nowSec: Math.floor(t / 1000),
      skewSec: skew,
      requireExp: false,
    });
    if (problem) {
      const result = authFailure(problem);
      remember(key, result, t + negativeTtl);
      return result;
    }
    const result: IntrospectionResult = { ok: true, claims };
    const expMs = typeof claims.exp === "number" ? claims.exp * 1000 : Infinity;
    remember(key, result, Math.min(t + ttl, expMs));
    return result;
  }

  return {
    async introspect(token) {
      const key = createHash("sha256").update(token, "utf8").digest("hex");
      const hit = cache.get(key);
      if (hit && hit.expiresAt > now()) {
        cache.delete(key);
        cache.set(key, hit);
        return hit.result;
      }
      if (hit) cache.delete(key);
      let pending = inflight.get(key);
      if (!pending) {
        pending = call(token, key).finally(() => inflight.delete(key));
        inflight.set(key, pending);
      }
      return pending;
    },
  };
}
