/**
 * Compact JWS / JWT verification with WebCrypto only (no dependency).
 *
 * Accepted algorithms: RS256, ES256, EdDSA (Ed25519). Everything else —
 * `none`, HS*, PS*, ES384… — is rejected. Keys come ONLY from the caller's
 * `getKeys` (the configured JWKS): header members that carry or point at keys
 * (`jwk`, `jku`, `x5u`, `x5c`) are never read. The header `alg` must match the
 * key type, and the JWK's own `alg`/`use`/`key_ops` when present.
 *
 * Never throws; failure reasons never contain token material.
 */
import type { webcrypto } from "node:crypto";

export type JwsAlg = "RS256" | "ES256" | "EdDSA";

export interface Jwk {
  kty: string;
  kid?: string;
  alg?: string;
  use?: string;
  key_ops?: string[];
  crv?: string;
  n?: string;
  e?: string;
  x?: string;
  y?: string;
}

export interface JwtHeader {
  alg?: unknown;
  kid?: unknown;
  typ?: unknown;
  crit?: unknown;
  [member: string]: unknown;
}

export type JwtClaims = Record<string, unknown>;

export interface DecodedJwt {
  header: JwtHeader;
  claims: JwtClaims;
  signingInput: string;
  signature: string;
}

export interface VerifyOptions {
  /** Candidate keys for this header (e.g. by kid). Throwing = key source unavailable. */
  getKeys: (header: JwtHeader) => Promise<Jwk[]>;
  issuer: string;
  /** Extra accepted `iss` values (`OIDC_ISSUER_ALIASES`); exact matches only. */
  issuerAliases?: readonly string[];
  audience: string;
  /** Milliseconds since the epoch. */
  now?: () => number;
  clockSkewSec?: number;
}

export type VerifyResult =
  | { ok: true; header: JwtHeader; claims: JwtClaims }
  | { ok: false; reason: string; unavailable?: boolean };

export const MAX_TOKEN_LENGTH = 8192;
export const MIN_RSA_BITS = 2048;
const ALGS: readonly JwsAlg[] = ["RS256", "ES256", "EdDSA"];
const ACCESS_TYPS = new Set(["jwt", "at+jwt", "application/at+jwt"]);
const B64URL_RE = /^[A-Za-z0-9_-]*$/;

function b64urlBytes(segment: string): Uint8Array | null {
  if (!B64URL_RE.test(segment)) return null;
  return new Uint8Array(Buffer.from(segment, "base64url"));
}

function jsonSegment(segment: string): Record<string, unknown> | null {
  const bytes = b64urlBytes(segment);
  if (!bytes || bytes.length === 0) return null;
  try {
    const value: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    );
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

/** Split and parse a compact JWS without verifying it. `null` when malformed. */
export function decodeJwt(token: string): DecodedJwt | null {
  if (token.length === 0 || token.length > MAX_TOKEN_LENGTH) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [h, p, s] = parts as [string, string, string];
  if (!B64URL_RE.test(s)) return null;
  const header = jsonSegment(h);
  const claims = jsonSegment(p);
  if (!header || !claims) return null;
  return { header, claims, signingInput: `${h}.${p}`, signature: s };
}

function keyProblem(alg: JwsAlg, jwk: Jwk): string | null {
  if (jwk.use !== undefined && jwk.use !== "sig")
    return "key is not a signing key";
  if (jwk.key_ops !== undefined && !jwk.key_ops.includes("verify"))
    return "key cannot verify";
  if (jwk.alg !== undefined && jwk.alg !== alg) return "key algorithm mismatch";
  switch (alg) {
    case "RS256": {
      if (jwk.kty !== "RSA" || !jwk.n || !jwk.e) return "key type mismatch";
      const n = b64urlBytes(jwk.n);
      if (!n) return "malformed key";
      let i = 0;
      while (i < n.length && n[i] === 0) i++;
      if ((n.length - i) * 8 < MIN_RSA_BITS)
        return `RSA key shorter than ${MIN_RSA_BITS} bits`;
      return null;
    }
    case "ES256":
      return jwk.kty === "EC" && jwk.crv === "P-256" && jwk.x && jwk.y
        ? null
        : "key type mismatch";
    case "EdDSA":
      return jwk.kty === "OKP" && jwk.crv === "Ed25519" && jwk.x
        ? null
        : "key type mismatch";
  }
}

type ImportAlgorithm = Parameters<typeof crypto.subtle.importKey>[2];
type VerifyAlgorithm = Parameters<typeof crypto.subtle.verify>[0];

const IMPORT: Record<JwsAlg, ImportAlgorithm> = {
  RS256: { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
  ES256: { name: "ECDSA", namedCurve: "P-256" },
  EdDSA: { name: "Ed25519" },
};
const VERIFY: Record<JwsAlg, VerifyAlgorithm> = {
  RS256: { name: "RSASSA-PKCS1-v1_5" },
  ES256: { name: "ECDSA", hash: "SHA-256" },
  EdDSA: { name: "Ed25519" },
};

const keyCache = new Map<string, Promise<CryptoKey>>();
const KEY_CACHE_MAX = 256;

function importKey(alg: JwsAlg, jwk: Jwk): Promise<CryptoKey> {
  // Only the public members — never pass through alg/use/key_ops/ext.
  const clean: webcrypto.JsonWebKey = { kty: jwk.kty };
  if (jwk.n) clean.n = jwk.n;
  if (jwk.e) clean.e = jwk.e;
  if (jwk.crv) clean.crv = jwk.crv;
  if (jwk.x) clean.x = jwk.x;
  if (jwk.y) clean.y = jwk.y;
  const id = `${alg}|${JSON.stringify(clean)}`;
  let cached = keyCache.get(id);
  if (!cached) {
    if (keyCache.size >= KEY_CACHE_MAX) keyCache.clear();
    cached = crypto.subtle.importKey("jwk", clean, IMPORT[alg], false, [
      "verify",
    ]);
    keyCache.set(id, cached);
    cached.catch(() => keyCache.delete(id));
  }
  return cached;
}

/** Verify one signature. Never throws. */
export async function verifySignature(
  alg: JwsAlg,
  jwk: Jwk,
  signingInput: string,
  signature: string,
): Promise<boolean> {
  if (keyProblem(alg, jwk)) return false;
  const sig = b64urlBytes(signature);
  if (!sig || sig.length === 0) return false;
  try {
    const key = await importKey(alg, jwk);
    return await crypto.subtle.verify(
      VERIFY[alg],
      key,
      sig,
      new TextEncoder().encode(signingInput),
    );
  } catch {
    return false;
  }
}

function audienceMatches(aud: unknown, expected: string): boolean {
  if (typeof aud === "string") return aud === expected;
  return Array.isArray(aud) && aud.some((a) => a === expected);
}

/** Validate registered claims (shared with introspection). `null` = valid. */
export function claimsProblem(
  claims: JwtClaims,
  opts: {
    issuer?: string;
    issuerAliases?: readonly string[];
    audience?: string;
    nowSec: number;
    skewSec: number;
    requireExp: boolean;
  },
): string | null {
  const { nowSec, skewSec } = opts;
  if (
    opts.issuer !== undefined &&
    claims.iss !== opts.issuer &&
    !(
      typeof claims.iss === "string" && opts.issuerAliases?.includes(claims.iss)
    )
  )
    return "issuer mismatch";
  if (
    opts.audience !== undefined &&
    !audienceMatches(claims.aud, opts.audience)
  ) {
    return "audience mismatch";
  }
  if (claims.exp === undefined) {
    if (opts.requireExp) return "token has no expiry";
  } else if (typeof claims.exp !== "number" || nowSec > claims.exp + skewSec) {
    return "token expired";
  }
  if (
    claims.nbf !== undefined &&
    (typeof claims.nbf !== "number" || claims.nbf > nowSec + skewSec)
  ) {
    return "token not yet valid";
  }
  if (
    claims.iat !== undefined &&
    (typeof claims.iat !== "number" || claims.iat > nowSec + skewSec)
  ) {
    return "token issued in the future";
  }
  return null;
}

export async function verifyJwt(
  token: string,
  opts: VerifyOptions,
): Promise<VerifyResult> {
  const decoded = decodeJwt(token);
  if (!decoded) return { ok: false, reason: "malformed token" };
  const { header, claims } = decoded;
  const alg = header.alg;
  if (typeof alg !== "string" || !ALGS.includes(alg as JwsAlg)) {
    return { ok: false, reason: "unsupported algorithm" };
  }
  if (header.crit !== undefined)
    return { ok: false, reason: "unsupported critical header" };
  if (header.typ !== undefined) {
    if (
      typeof header.typ !== "string" ||
      !ACCESS_TYPS.has(header.typ.toLowerCase())
    ) {
      return { ok: false, reason: "not an access token" };
    }
  }

  let keys: Jwk[];
  try {
    keys = await opts.getKeys(header);
  } catch {
    return { ok: false, reason: "signing keys unavailable", unavailable: true };
  }
  const kid = typeof header.kid === "string" ? header.kid : undefined;
  const candidates = keys.filter((k) => kid === undefined || k.kid === kid);
  if (candidates.length === 0)
    return { ok: false, reason: "no matching signing key" };

  let lastProblem = "invalid signature";
  let verified = false;
  for (const jwk of candidates.slice(0, 8)) {
    const problem = keyProblem(alg as JwsAlg, jwk);
    if (problem) {
      lastProblem = problem;
      continue;
    }
    if (
      await verifySignature(
        alg as JwsAlg,
        jwk,
        decoded.signingInput,
        decoded.signature,
      )
    ) {
      verified = true;
      break;
    }
    lastProblem = "invalid signature";
  }
  if (!verified) return { ok: false, reason: lastProblem };

  if ("nonce" in claims)
    return { ok: false, reason: "ID tokens are not accepted" };
  const problem = claimsProblem(claims, {
    issuer: opts.issuer,
    issuerAliases: opts.issuerAliases,
    audience: opts.audience,
    nowSec: Math.floor((opts.now ?? Date.now)() / 1000),
    skewSec: opts.clockSkewSec ?? 60,
    requireExp: true,
  });
  if (problem) return { ok: false, reason: problem };
  return { ok: true, header, claims };
}
