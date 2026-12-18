import { describe, expect, it } from "bun:test";
import {
  b64url,
  generateSigningKey,
  signJwt,
  startFakeIdp,
} from "./fake-idp.js";

describe("fake-idp signing helpers", () => {
  it("should base64url-encode strings and bytes without padding", () => {
    expect(b64url("hi?")).toBe("aGk_");
    expect(b64url(new Uint8Array([251, 255]))).toBe("-_8");
  });

  it("should produce a three-part token whose header carries alg, kid and extras", async () => {
    const k = await generateSigningKey("EdDSA", "k1");
    expect(k.publicJwk).toMatchObject({
      kty: "OKP",
      crv: "Ed25519",
      kid: "k1",
      use: "sig",
    });
    expect("d" in k.publicJwk).toBe(false);
    const token = await signJwt(k, { sub: "x" }, { typ: "at+jwt" });
    const [h, p, s] = token.split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({
      alg: "EdDSA",
      kid: "k1",
      typ: "at+jwt",
    });
    expect(JSON.parse(Buffer.from(p!, "base64url").toString())).toEqual({
      sub: "x",
    });
    expect(s!.length).toBeGreaterThan(10);
  });
});

describe("startFakeIdp", () => {
  it("should serve discovery, JWKS and client-authenticated introspection on loopback", async () => {
    const k = await generateSigningKey("ES256", "k1");
    const idp = startFakeIdp({
      keys: [k],
      client: { id: "c", secret: "s" },
      introspect: (token) =>
        token === "good" ? { active: true, sub: "u" } : { active: false },
    });
    try {
      expect(idp.issuer).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const meta = (await (
        await fetch(`${idp.issuer}/.well-known/openid-configuration`)
      ).json()) as {
        issuer: string;
        jwks_uri: string;
        introspection_endpoint: string;
      };
      expect(meta.issuer).toBe(idp.issuer);
      const jwks = (await (await fetch(meta.jwks_uri)).json()) as {
        keys: unknown[];
      };
      expect(jwks.keys).toEqual([k.publicJwk]);

      const basic = `Basic ${Buffer.from("c:s").toString("base64")}`;
      const post = (auth: string, token: string) =>
        fetch(meta.introspection_endpoint, {
          method: "POST",
          headers: {
            authorization: auth,
            "content-type": "application/x-www-form-urlencoded",
          },
          body: `token=${token}`,
        });
      expect(await (await post(basic, "good")).json()).toEqual({
        active: true,
        sub: "u",
      });
      expect((await post("Basic eDp5", "good")).status).toBe(401);

      const k2 = await generateSigningKey("EdDSA", "k2");
      idp.setKeys([k, k2]);
      expect(
        ((await (await fetch(meta.jwks_uri)).json()) as { keys: unknown[] })
          .keys,
      ).toHaveLength(2);
      expect(idp.requests.filter((r) => r === "/introspect")).toHaveLength(2);
    } finally {
      idp.stop();
    }
  });
});
