// Test-only OIDC identity provider for the knowledge E2E (Phase 8, approved
// deviation 3): discovery, JWKS, the RFC 8628 device flow and the refresh
// grant, on loopback http (accepted by both the server and `knowledge
// login`). Tokens are real RS256 JWTs signed with the helpers of
// src/knowledge/auth/fake-idp.ts, so the server verifies them through its
// normal JWKS path.
//
// - A device code is approved on its first poll, as whoever `setIdentity`
//   names at that moment.
// - A refresh keeps the identity its refresh token was issued to.
// - Claims follow Zitadel's shape: the tenant in
//   `urn:zitadel:iam:user:resourceowner:id`, roles as a string array in
//   `urn:zitadel:iam:org:project:roles` (e.g. `knowledge:endpoint:write`).

import { randomUUID } from "node:crypto";
import {
  generateSigningKey,
  signJwt,
} from "../../../src/knowledge/auth/fake-idp.ts";

export const TENANT_CLAIM = "urn:zitadel:iam:user:resourceowner:id";
export const ROLES_CLAIM = "urn:zitadel:iam:org:project:roles";

export interface Identity {
  sub: string;
  tenant: string;
  roles: string[];
}

export interface DeviceIdp {
  issuer: string;
  setIdentity(id: Identity): void;
  /** Lifetime of the next access tokens, in seconds. */
  setAccessTtl(sec: number): void;
  /** Refresh grants served so far. */
  refreshes(): number;
  stop(): void;
}

export function decodeJwtClaims(jwt: string): Record<string, unknown> {
  const part = jwt.split(".")[1] ?? "";
  return JSON.parse(Buffer.from(part, "base64url").toString("utf8"));
}

export async function startDeviceIdp(opts: {
  audience: string;
}): Promise<DeviceIdp> {
  const key = await generateSigningKey("RS256", "e2e-key");
  let identity: Identity = { sub: "user", tenant: "org", roles: [] };
  let accessTtl = 3600;
  let refreshCount = 0;
  const devices = new Map<string, Identity | null>();
  const refreshTokens = new Map<string, Identity>();

  const json = (body: unknown, status = 200) =>
    Response.json(body, {
      status,
      headers: { "cache-control": "no-store" },
    });

  async function tokens(issuer: string, who: Identity) {
    const now = Math.floor(Date.now() / 1000);
    const base = {
      iss: issuer,
      sub: who.sub,
      iat: now,
      [TENANT_CLAIM]: who.tenant,
    };
    const access = await signJwt(key, {
      ...base,
      aud: opts.audience,
      exp: now + accessTtl,
      jti: randomUUID(),
      [ROLES_CLAIM]: who.roles,
    });
    const idToken = await signJwt(key, {
      ...base,
      aud: "sentinal-cli",
      exp: now + 3600,
    });
    const refresh = `rt-${randomUUID()}`;
    refreshTokens.set(refresh, who);
    return {
      access_token: access,
      token_type: "Bearer",
      expires_in: accessTtl,
      refresh_token: refresh,
      id_token: idToken,
    };
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const u = new URL(req.url);
      const issuer = u.origin;
      if (u.pathname === "/.well-known/openid-configuration") {
        return json({
          issuer,
          jwks_uri: `${issuer}/keys`,
          device_authorization_endpoint: `${issuer}/oauth/device`,
          token_endpoint: `${issuer}/oauth/token`,
          grant_types_supported: [
            "urn:ietf:params:oauth:grant-type:device_code",
            "refresh_token",
          ],
        });
      }
      if (u.pathname === "/keys") return json({ keys: [key.publicJwk] });
      if (req.method !== "POST") return json({ error: "not_found" }, 404);
      const form = new URLSearchParams(await req.text());
      if (u.pathname === "/oauth/device") {
        const code = `dc-${randomUUID()}`;
        devices.set(code, null);
        return json({
          device_code: code,
          user_code: "E2E-CODE",
          verification_uri: `${issuer}/device`,
          expires_in: 600,
          interval: 1,
        });
      }
      if (u.pathname === "/oauth/token") {
        const grant = form.get("grant_type");
        if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
          const code = form.get("device_code") ?? "";
          if (!devices.has(code)) return json({ error: "invalid_grant" }, 400);
          devices.delete(code);
          return json(await tokens(issuer, identity));
        }
        if (grant === "refresh_token") {
          const who = refreshTokens.get(form.get("refresh_token") ?? "");
          if (!who) return json({ error: "invalid_grant" }, 400);
          refreshCount++;
          return json(await tokens(issuer, who));
        }
        return json({ error: "unsupported_grant_type" }, 400);
      }
      return json({ error: "not_found" }, 404);
    },
  });

  return {
    issuer: `http://127.0.0.1:${server.port}`,
    setIdentity(id) {
      identity = id;
    },
    setAccessTtl(sec) {
      accessTtl = sec;
    },
    refreshes: () => refreshCount,
    stop: () => server.stop(true),
  };
}
