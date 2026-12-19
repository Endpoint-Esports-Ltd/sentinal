/**
 * OIDC discovery (`/.well-known/openid-configuration`) and the shared rules
 * for every outbound IdP request:
 * - https only, except plain http to a loopback host (local test IdPs);
 * - redirects are refused (`redirect: "error"`), so a compromised endpoint
 *   cannot bounce us to another host;
 * - a bounded timeout.
 */
import { z } from "zod";
import { isLoopbackAddress } from "./none.js";

export type FetchLike = typeof fetch;

export const IDP_TIMEOUT_MS = 5000;

export function requireSecureUrl(value: string, what: string): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} is not a valid URL`);
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol === "https:") return url;
  if (url.protocol === "http:" && isLoopbackAddress(host)) return url;
  throw new Error(`${what} must use https (got ${url.protocol}//${url.host})`);
}

/** GET/POST an IdP endpoint and parse JSON. Throws on any transport/HTTP/JSON error. */
export async function fetchIdpJson(
  fetchImpl: FetchLike,
  url: URL,
  init: RequestInit = {},
): Promise<{ status: number; body: unknown }> {
  const res = await fetchImpl(url.href, {
    ...init,
    redirect: "error",
    signal: AbortSignal.timeout(IDP_TIMEOUT_MS),
    headers: { accept: "application/json", ...(init.headers ?? {}) },
  });
  if (!res.ok) throw new Error(`IdP endpoint answered HTTP ${res.status}`);
  return { status: res.status, body: await res.json() };
}

const MetadataSchema = z.object({
  issuer: z.string().min(1),
  jwks_uri: z.string().min(1),
  introspection_endpoint: z.string().min(1).optional(),
});

export type OidcMetadata = z.infer<typeof MetadataSchema>;

const trimSlash = (s: string) => s.replace(/\/+$/, "");

export async function discoverOidc(
  issuer: string,
  fetchImpl: FetchLike = fetch,
): Promise<OidcMetadata> {
  const base = trimSlash(issuer);
  const url = requireSecureUrl(
    `${base}/.well-known/openid-configuration`,
    "issuer",
  );
  const { body } = await fetchIdpJson(fetchImpl, url);
  const parsed = MetadataSchema.safeParse(body);
  if (!parsed.success) throw new Error("OIDC discovery document is invalid");
  const meta = parsed.data;
  if (trimSlash(meta.issuer) !== base) {
    throw new Error(
      "OIDC discovery issuer does not match the configured issuer",
    );
  }
  requireSecureUrl(meta.jwks_uri, "jwks_uri");
  if (meta.introspection_endpoint) {
    requireSecureUrl(meta.introspection_endpoint, "introspection_endpoint");
  }
  return {
    issuer: meta.issuer,
    jwks_uri: meta.jwks_uri,
    ...(meta.introspection_endpoint
      ? { introspection_endpoint: meta.introspection_endpoint }
      : {}),
  };
}

export interface DiscoveryOptions {
  issuer: string;
  fetch?: FetchLike;
  now?: () => number;
  /** Default 1 hour. */
  ttlMs?: number;
  /** After a failed fetch, no new fetch for this long (default 5 s). */
  failureCooldownMs?: number;
}

export interface Discovery {
  /** Cached metadata; throws only when it was never fetched successfully. */
  get(): Promise<OidcMetadata>;
}

export function createDiscovery(opts: DiscoveryOptions): Discovery {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? 3_600_000;
  let cached: { meta: OidcMetadata; at: number } | null = null;
  const failureCooldown = opts.failureCooldownMs ?? 5000;
  let inflight: Promise<OidcMetadata> | null = null;
  let failure: { at: number; error: unknown } | null = null;

  function refresh(): Promise<OidcMetadata> {
    inflight ??= discoverOidc(opts.issuer, opts.fetch ?? fetch)
      .then((meta) => {
        cached = { meta, at: now() };
        failure = null;
        return meta;
      })
      .catch((error: unknown) => {
        failure = { at: now(), error };
        throw error;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  return {
    async get() {
      if (cached && now() - cached.at < ttl) return cached.meta;
      // A recent failure: do not hammer the IdP — serve stale or fail fast.
      if (failure && !inflight && now() - failure.at < failureCooldown) {
        if (cached) return cached.meta;
        throw failure.error;
      }
      try {
        return await refresh();
      } catch (err) {
        if (cached) return cached.meta;
        throw err;
      }
    },
  };
}
