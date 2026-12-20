import { describe, expect, it } from "bun:test";
import {
  generateSigningKey,
  signJwt,
  b64url,
  type SigningKey,
} from "./fake-idp.js";
import {
  decodeJwt,
  verifyJwt,
  verifySignature,
  type Jwk,
  type JwsAlg,
} from "./jws.js";

const ISS = "https://idp.example.test";
const AUD = "knowledge-api";
const NOW = 1_800_000_000_000;

function claims(extra: Record<string, unknown> = {}) {
  return {
    iss: ISS,
    aud: AUD,
    sub: "u1",
    exp: NOW / 1000 + 300,
    iat: NOW / 1000,
    ...extra,
  };
}

async function verify(
  token: string,
  keys: Jwk[],
  opts: Partial<Parameters<typeof verifyJwt>[1]> = {},
) {
  return verifyJwt(token, {
    getKeys: async () => keys,
    issuer: ISS,
    audience: AUD,
    now: () => NOW,
    ...opts,
  });
}

const keyCache = new Map<JwsAlg, SigningKey>();
async function key(alg: JwsAlg): Promise<SigningKey> {
  let k = keyCache.get(alg);
  if (!k) {
    k = await generateSigningKey(alg, `kid-${alg}`);
    keyCache.set(alg, k);
  }
  return k;
}

describe("verifyJwt — algorithms", () => {
  for (const alg of ["RS256", "ES256", "EdDSA"] as const) {
    it(`should verify a valid ${alg} token`, async () => {
      const k = await key(alg);
      const token = await signJwt(k, claims());
      const r = await verify(token, [k.publicJwk]);
      expect(r.ok).toBe(true);
      if (r.ok) expect(r.claims.sub).toBe("u1");
    });
  }

  it("should verify the RFC 7515 A.3 ES256 example signature (raw r||s)", async () => {
    const jwk: Jwk = {
      kty: "EC",
      crv: "P-256",
      x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU",
      y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0",
    };
    const input =
      "eyJhbGciOiJFUzI1NiJ9.eyJpc3MiOiJqb2UiLA0KICJleHAiOjEzMDA4MTkzODAsDQogImh0dHA6Ly9leGFtcGxlLmNvbS9pc19yb290Ijp0cnVlfQ";
    const sig =
      "DtEhU3ljbEg8L38VWAfUAqOyKAM6-Xx-F4GawxaepmXFCgfTjDxw5djxLa8ISlSApmWQxfKTUJqPP3-Kg6NU1Q";
    expect(await verifySignature("ES256", jwk, input, sig)).toBe(true);
    expect(await verifySignature("ES256", jwk, input + "x", sig)).toBe(false);
  });
});

describe("verifyJwt — algorithm confusion", () => {
  it("should reject alg none", async () => {
    const k = await key("RS256");
    const header = b64url(JSON.stringify({ alg: "none", kid: k.kid }));
    const payload = b64url(JSON.stringify(claims()));
    const r = await verify(`${header}.${payload}.`, [k.publicJwk]);
    expect(r.ok).toBe(false);
  });

  it("should reject HS256 even when the RSA public key is used as the HMAC secret", async () => {
    const k = await key("RS256");
    const header = b64url(JSON.stringify({ alg: "HS256", kid: k.kid }));
    const payload = b64url(JSON.stringify(claims()));
    const secret = new TextEncoder().encode(JSON.stringify(k.publicJwk));
    const hk = await crypto.subtle.importKey(
      "raw",
      secret,
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await crypto.subtle.sign(
      "HMAC",
      hk,
      new TextEncoder().encode(`${header}.${payload}`),
    );
    const r = await verify(
      `${header}.${payload}.${b64url(new Uint8Array(sig))}`,
      [k.publicJwk],
    );
    expect(r).toMatchObject({ ok: false });
  });

  it("should reject a token whose alg does not match the key type", async () => {
    const ec = await key("ES256");
    const rsa = await key("RS256");
    const token = await signJwt(ec, claims(), { kid: rsa.kid });
    const r = await verify(token, [{ ...rsa.publicJwk }]);
    expect(r.ok).toBe(false);
  });

  it("should reject when the JWK's own alg differs from the header alg", async () => {
    const k = await key("RS256");
    const token = await signJwt(k, claims());
    const r = await verify(token, [{ ...k.publicJwk, alg: "RS512" }]);
    expect(r.ok).toBe(false);
  });

  it("should reject an encryption-only key", async () => {
    const k = await key("ES256");
    const token = await signJwt(k, claims());
    expect((await verify(token, [{ ...k.publicJwk, use: "enc" }])).ok).toBe(
      false,
    );
  });

  it("should ignore a key embedded in the header (jwk/jku/x5u/x5c)", async () => {
    const attacker = await generateSigningKey("ES256", "evil");
    const token = await signJwt(attacker, claims(), {
      jwk: attacker.publicJwk,
      jku: "https://evil.test/jwks",
      x5u: "https://evil.test/cert",
      x5c: ["AAAA"],
    });
    const legit = await key("ES256");
    expect((await verify(token, [legit.publicJwk])).ok).toBe(false);
    expect((await verify(token, [])).ok).toBe(false);
  });

  it("should reject RSA keys shorter than 2048 bits", async () => {
    const weak = await generateSigningKey("RS256", "weak", 1024);
    const token = await signJwt(weak, claims());
    const r = await verify(token, [weak.publicJwk]);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("2048");
  });

  it("should reject a crit header", async () => {
    const k = await key("EdDSA");
    const token = await signJwt(k, claims(), { crit: ["exp"] });
    expect((await verify(token, [k.publicJwk])).ok).toBe(false);
  });
});

describe("verifyJwt — integrity and claims", () => {
  it("should reject a tampered payload", async () => {
    const k = await key("RS256");
    const [h, , s] = (await signJwt(k, claims())).split(".");
    const forged = b64url(JSON.stringify(claims({ sub: "admin" })));
    expect((await verify(`${h}.${forged}.${s}`, [k.publicJwk])).ok).toBe(false);
  });

  const cases: [string, Record<string, unknown>, Record<string, unknown>?][] = [
    ["wrong issuer", { iss: "https://other.test" }],
    ["wrong audience", { aud: "other-api" }],
    ["missing audience", { aud: undefined }],
    ["missing exp", { exp: undefined }],
    ["expired beyond skew", { exp: NOW / 1000 - 61 }],
    ["nbf in the future beyond skew", { nbf: NOW / 1000 + 120 }],
    ["iat in the future beyond skew", { iat: NOW / 1000 + 120 }],
    ["an ID token (nonce)", { nonce: "n-1" }],
    ["a non-access typ", {}, { typ: "id_token+jwt" }],
  ];
  for (const [name, extra, header] of cases) {
    it(`should reject ${name}`, async () => {
      const k = await key("ES256");
      const r = await verify(await signJwt(k, claims(extra), header), [
        k.publicJwk,
      ]);
      expect(r.ok).toBe(false);
    });
  }

  it("should accept an audience array, exp within skew and typ at+jwt", async () => {
    const k = await key("ES256");
    const token = await signJwt(
      k,
      claims({ aud: ["x", AUD], exp: NOW / 1000 - 30 }),
      {
        typ: "at+jwt",
      },
    );
    expect((await verify(token, [k.publicJwk])).ok).toBe(true);
  });

  it("should accept a configured issuer alias and nothing else", async () => {
    const k = await key("ES256");
    const aliased = await signJwt(k, claims({ iss: "idp.example.test" }));
    const other = await signJwt(k, claims({ iss: "https://other.test" }));
    expect(await verify(aliased, [k.publicJwk])).toMatchObject({
      ok: false,
      reason: "issuer mismatch",
    });
    const opts = { issuerAliases: ["idp.example.test"] };
    expect((await verify(aliased, [k.publicJwk], opts)).ok).toBe(true);
    expect(
      (await verify(await signJwt(k, claims()), [k.publicJwk], opts)).ok,
    ).toBe(true);
    expect(await verify(other, [k.publicJwk], opts)).toMatchObject({
      ok: false,
      reason: "issuer mismatch",
    });
  });

  it("should pick the key by kid among several", async () => {
    const a = await key("RS256");
    const b = await key("ES256");
    const token = await signJwt(b, claims());
    expect((await verify(token, [a.publicJwk, b.publicJwk])).ok).toBe(true);
  });

  it("should report an unavailable key source as retryable", async () => {
    const k = await key("ES256");
    const r = await verifyJwt(await signJwt(k, claims()), {
      getKeys: async () => {
        throw new Error("network down");
      },
      issuer: ISS,
      audience: AUD,
      now: () => NOW,
    });
    expect(r).toMatchObject({ ok: false, unavailable: true });
  });
});

describe("decodeJwt — malformed input never throws", () => {
  for (const bad of [
    "",
    "a.b",
    "a.b.c.d",
    "!!!.e30.",
    "e30.!!!.",
    "bm90anNvbg.e30.",
    "x".repeat(9000),
  ]) {
    it(`should return null for ${JSON.stringify(bad.slice(0, 20))}`, () => {
      expect(decodeJwt(bad)).toBeNull();
    });
  }

  it("should reject oversized tokens before decoding", async () => {
    const r = await verify(`eyJ${"A".repeat(9000)}.e30.`, []);
    expect(r.ok).toBe(false);
  });
});
