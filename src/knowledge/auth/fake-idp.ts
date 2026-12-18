/**
 * TEST SUPPORT — a local fake OIDC identity provider: signing keys, JWT
 * signing, and (see `startFakeIdp`) a Bun.serve discovery/JWKS/introspection
 * server. Never used in production code paths; exported so later phases
 * (server, client) can test against real tokens without a real IdP.
 */
import type { Jwk, JwsAlg } from "./jws.js";

export interface SigningKey {
  alg: JwsAlg;
  kid: string;
  privateKey: CryptoKey;
  /** Public JWK with `kid`, `alg` and `use: "sig"`; no private members. */
  publicJwk: Jwk;
}

type GenAlgorithm = Parameters<typeof crypto.subtle.generateKey>[0];
type SignAlgorithm = Parameters<typeof crypto.subtle.sign>[0];

const GEN: Record<JwsAlg, (bits: number) => GenAlgorithm> = {
  RS256: (bits) => ({
    name: "RSASSA-PKCS1-v1_5",
    modulusLength: bits,
    publicExponent: new Uint8Array([1, 0, 1]),
    hash: "SHA-256",
  }),
  ES256: () => ({ name: "ECDSA", namedCurve: "P-256" }),
  EdDSA: () => ({ name: "Ed25519" }),
};

const SIGN: Record<JwsAlg, SignAlgorithm> = {
  RS256: { name: "RSASSA-PKCS1-v1_5" },
  ES256: { name: "ECDSA", hash: "SHA-256" },
  EdDSA: { name: "Ed25519" },
};

export function b64url(input: string | Uint8Array): string {
  const bytes =
    typeof input === "string" ? new TextEncoder().encode(input) : input;
  return Buffer.from(bytes).toString("base64url");
}

export async function generateSigningKey(
  alg: JwsAlg,
  kid: string,
  modulusLength = 2048,
): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(GEN[alg](modulusLength), true, [
    "sign",
    "verify",
  ])) as CryptoKeyPair;
  const exported = (await crypto.subtle.exportKey(
    "jwk",
    pair.publicKey,
  )) as Record<string, unknown>;
  const publicJwk: Jwk = { kty: String(exported.kty), kid, alg, use: "sig" };
  for (const member of ["n", "e", "crv", "x", "y"] as const) {
    if (typeof exported[member] === "string")
      publicJwk[member] = exported[member] as string;
  }
  return { alg, kid, privateKey: pair.privateKey, publicJwk };
}

/** Sign `claims` as a compact JWS. `header` entries override/extend `{alg, kid}`. */
export async function signJwt(
  key: SigningKey,
  claims: Record<string, unknown>,
  header: Record<string, unknown> = {},
): Promise<string> {
  const h = b64url(JSON.stringify({ alg: key.alg, kid: key.kid, ...header }));
  const p = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(
    SIGN[key.alg],
    key.privateKey,
    new TextEncoder().encode(`${h}.${p}`),
  );
  return `${h}.${p}.${b64url(new Uint8Array(sig))}`;
}

export interface FakeIdpOptions {
  keys: SigningKey[];
  /** Client credentials the introspection endpoint requires (HTTP Basic). */
  client?: { id: string; secret: string };
  /** Introspection response for a token. Default: `{ active: false }`. */
  introspect?: (token: string) => Record<string, unknown>;
}

export interface FakeIdp {
  /** `http://127.0.0.1:<port>` — loopback http is accepted by `requireSecureUrl`. */
  issuer: string;
  /** Paths requested so far, in order. */
  requests: string[];
  setKeys(keys: SigningKey[]): void;
  stop(): void;
}

/** Start a loopback fake IdP: discovery, `/keys` (JWKS) and `/introspect`. */
export function startFakeIdp(opts: FakeIdpOptions): FakeIdp {
  let keys = opts.keys;
  const requests: string[] = [];
  const expectedAuth = opts.client
    ? `Basic ${Buffer.from(
        `${encodeURIComponent(opts.client.id)}:${encodeURIComponent(opts.client.secret)}`,
      ).toString("base64")}`
    : null;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req): Promise<Response> {
      const url = new URL(req.url);
      requests.push(url.pathname);
      const issuer = url.origin;
      if (url.pathname === "/.well-known/openid-configuration") {
        return Response.json({
          issuer,
          jwks_uri: `${issuer}/keys`,
          introspection_endpoint: `${issuer}/introspect`,
        });
      }
      if (url.pathname === "/keys")
        return Response.json({ keys: keys.map((k) => k.publicJwk) });
      if (url.pathname === "/introspect" && req.method === "POST") {
        if (expectedAuth && req.headers.get("authorization") !== expectedAuth) {
          return Response.json({ error: "invalid_client" }, { status: 401 });
        }
        const token = new URLSearchParams(await req.text()).get("token") ?? "";
        return Response.json(
          opts.introspect ? opts.introspect(token) : { active: false },
        );
      }
      return new Response("not found", { status: 404 });
    },
  });
  return {
    issuer: `http://127.0.0.1:${server.port}`,
    requests,
    setKeys(next) {
      keys = next;
    },
    stop() {
      server.stop(true);
    },
  };
}
