/**
 * JWKS cache with key rotation.
 *
 * - Keys are cached for `ttlMs` (default 10 min) and refreshed afterwards;
 *   if a refresh fails the previous keys keep serving (IdP blips do not
 *   lock everyone out).
 * - An unknown `kid` triggers ONE refetch, at most once per `cooldownMs`
 *   (default 30 s), single-flight — a flood of bogus kids cannot turn the
 *   server into a JWKS fetch amplifier.
 * - Entries that are malformed or not signing keys (`use` other than `sig`)
 *   are dropped.
 */
import { fetchIdpJson, requireSecureUrl, type FetchLike } from "./discovery.js";
import type { Jwk, JwtHeader } from "./jws.js";

export interface JwksCacheOptions {
  /** The JWKS URL, or a resolver (e.g. from discovery). */
  jwksUri: string | (() => Promise<string> | string);
  fetch?: FetchLike;
  now?: () => number;
  ttlMs?: number;
  cooldownMs?: number;
}

export interface JwksCache {
  /** Candidate keys for a JWS header. Throws when no keys were ever obtained. */
  getKeys(header: JwtHeader): Promise<Jwk[]>;
}

function sanitize(body: unknown): Jwk[] {
  if (
    !body ||
    typeof body !== "object" ||
    !Array.isArray((body as { keys?: unknown }).keys)
  ) {
    throw new Error("JWKS document is invalid");
  }
  const out: Jwk[] = [];
  for (const k of (body as { keys: unknown[] }).keys) {
    if (!k || typeof k !== "object") continue;
    const key = k as Record<string, unknown>;
    if (typeof key.kty !== "string") continue;
    if (key.use !== undefined && key.use !== "sig") continue;
    out.push(key as unknown as Jwk);
  }
  return out;
}

export function createJwksCache(opts: JwksCacheOptions): JwksCache {
  const now = opts.now ?? Date.now;
  const ttl = opts.ttlMs ?? 600_000;
  const cooldown = opts.cooldownMs ?? 30_000;
  let keys: Jwk[] | null = null;
  let fetchedAt = -Infinity;
  let attemptedAt = -Infinity;
  let inflight: Promise<void> | null = null;
  let lastError: unknown = null;

  async function resolveUri(): Promise<URL> {
    const raw =
      typeof opts.jwksUri === "string" ? opts.jwksUri : await opts.jwksUri();
    return requireSecureUrl(raw, "jwks_uri");
  }

  function refresh(): Promise<void> {
    inflight ??= (async () => {
      attemptedAt = now();
      const url = await resolveUri();
      const { body } = await fetchIdpJson(opts.fetch ?? fetch, url);
      keys = sanitize(body);
      fetchedAt = now();
      lastError = null;
    })()
      .catch((error: unknown) => {
        lastError = error;
        throw error;
      })
      .finally(() => {
        inflight = null;
      });
    return inflight;
  }

  const select = (all: Jwk[], kid: string | undefined) =>
    kid === undefined ? all : all.filter((k) => k.kid === kid);

  return {
    async getKeys(header) {
      const kid = typeof header.kid === "string" ? header.kid : undefined;
      const coolingDown =
        lastError !== null && !inflight && now() - attemptedAt < cooldown;
      if (keys === null && coolingDown) throw lastError;
      if ((keys === null || now() - fetchedAt >= ttl) && !coolingDown) {
        try {
          await refresh();
        } catch (err) {
          if (keys === null) throw err;
        }
      }
      const found = select(keys!, kid);
      if (found.length > 0 || kid === undefined) return found;
      // Unknown kid: maybe a rotation. Refetch once per cooldown.
      if (inflight) {
        await inflight.catch(() => {});
      } else if (now() - attemptedAt >= cooldown) {
        await refresh().catch(() => {});
      }
      return select(keys!, kid);
    },
  };
}
