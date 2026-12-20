/**
 * Test fixture: a scripted OAuth 2.0 device-flow IdP (RFC 8628 + refresh +
 * RFC 7009 revocation) behind an injected `fetch`, with a fake clock.
 * Tests only — never imported by product code.
 */
import type { OidcConfig } from "./login-config.js";

export const OIDC: OidcConfig = {
  issuer: "https://id.example",
  clientId: "sentinal-cli",
  scope: "openid offline_access",
  tenantClaim: "urn:zitadel:iam:user:resourceowner:id",
  endpointHosts: [],
};

const b64 = (v: unknown) =>
  Buffer.from(JSON.stringify(v)).toString("base64url");

/** An unsigned JWT with `claims` (the client never verifies it). */
export function idToken(claims: Record<string, unknown>): string {
  return `${b64({ alg: "none" })}.${b64(claims)}.sig`;
}

export type PollStep =
  | "ok"
  | "authorization_pending"
  | "slow_down"
  | "expired_token"
  | "access_denied";

export function fakeIdp(
  script: PollStep[],
  disco: Record<string, unknown> = {},
  opts: {
    idToken?: boolean;
    /** Refresh answers, in order; default all "ok". */
    refresh?: Array<"ok" | "invalid_grant">;
    expiresIn?: number;
    /** Serve the OAuth endpoints from this origin instead of the issuer's. */
    endpointBase?: string;
  } = {},
) {
  let clock = 1_800_000_000_000;
  const slept: number[] = [];
  const revoked: string[] = [];
  const refreshes: string[] = [];
  let poll = 0;
  let issued = 0;
  let refreshN = 0;
  const iss = OIDC.issuer;
  const ep = opts.endpointBase ?? iss;
  const doc = {
    issuer: iss,
    device_authorization_endpoint: `${ep}/oauth/device`,
    token_endpoint: `${ep}/oauth/token`,
    revocation_endpoint: `${ep}/oauth/revoke`,
    ...disco,
  };
  const json = (status: number, body: unknown) =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  const tokens = () => {
    issued++;
    return json(200, {
      access_token: `at-${issued}`,
      refresh_token: `rt-${issued}`,
      token_type: "Bearer",
      expires_in: opts.expiresIn ?? 3600,
      ...(opts.idToken === false
        ? {}
        : {
            id_token: idToken({
              iss,
              sub: "user-1",
              [OIDC.tenantClaim]: "org-9",
            }),
          }),
    });
  };
  const fetch = async (
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> => {
    const url = String(input instanceof Request ? input.url : input);
    const form = new URLSearchParams(String(init?.body ?? ""));
    if (url === `${iss}/.well-known/openid-configuration`) {
      return json(200, doc);
    }
    if (url === `${ep}/oauth/device`) {
      if (form.get("client_id") !== OIDC.clientId) return json(400, {});
      return json(200, {
        device_code: "dc-secret",
        user_code: "ABCD-EFGH",
        verification_uri: "https://id.example/device",
        expires_in: 600,
      });
    }
    if (url === `${ep}/oauth/token`) {
      const grant = form.get("grant_type");
      if (grant === "refresh_token") {
        refreshes.push(form.get("refresh_token") ?? "");
        const step = opts.refresh?.[refreshN++] ?? "ok";
        if (step === "invalid_grant") {
          return json(400, { error: "invalid_grant" });
        }
        return tokens();
      }
      if (form.get("device_code") !== "dc-secret") {
        return json(400, { error: "invalid_grant" });
      }
      const step = script[Math.min(poll++, script.length - 1)]!;
      return step === "ok" ? tokens() : json(400, { error: step });
    }
    if (url === `${ep}/oauth/revoke`) {
      revoked.push(form.get("token") ?? "");
      return new Response("", { status: 200 });
    }
    return json(404, {});
  };
  return {
    fetch,
    now: () => clock,
    sleep: async (ms: number) => {
      slept.push(ms);
      clock += ms;
    },
    advance: (ms: number) => {
      clock += ms;
    },
    slept,
    revoked,
    refreshes,
  };
}
