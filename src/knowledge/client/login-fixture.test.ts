import { describe, it, expect } from "bun:test";
import { fakeIdp, idToken, OIDC } from "./login-fixture.js";

describe("fakeIdp", () => {
  it("should serve discovery and script the device-code polls", async () => {
    const idp = fakeIdp(["authorization_pending", "ok"]);
    const d = await idp.fetch(
      `${OIDC.issuer}/.well-known/openid-configuration`,
    );
    expect(((await d.json()) as { issuer: string }).issuer).toBe(OIDC.issuer);
    const poll = () =>
      idp.fetch(`${OIDC.issuer}/oauth/token`, {
        method: "POST",
        body: new URLSearchParams({ device_code: "dc-secret" }).toString(),
      });
    expect((await poll()).status).toBe(400);
    expect((await poll()).status).toBe(200);
  });

  it("should build an unsigned JWT carrying the claims", () => {
    const t = idToken({ sub: "x" });
    const payload = JSON.parse(
      Buffer.from(t.split(".")[1]!, "base64url").toString(),
    );
    expect(payload).toEqual({ sub: "x" });
  });
});
