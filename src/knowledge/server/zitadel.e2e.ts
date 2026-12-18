/**
 * Opt-in (`SENTINAL_TEST_ZITADEL=1`, Phase 4 Task 14): what a REAL Zitadel's
 * RFC 7662 introspection of a personal access token gives the server.
 *
 *   OUT=$TMPDIR/sentinal-zitadel tests/load/zitadel/bootstrap.sh up
 *   SENTINAL_TEST_ZITADEL=1 SENTINAL_ZITADEL_ENV=$TMPDIR/sentinal-zitadel/zitadel.env \
 *     bun test ./src/knowledge/server/zitadel.e2e.ts
 *   tests/load/zitadel/bootstrap.sh down
 *
 * Recorded result (2026-12-18, ghcr.io/zitadel/zitadel:latest): the PAT
 * introspects with `sub`, `aud` (API app + project) and both project roles
 * claims keyed by the org id, but WITHOUT
 * `urn:zitadel:iam:user:resourceowner:id` — so the default mapping refuses
 * it. With the bootstrap's action (`knowledge_tenant` claim) and
 * `OIDC_TENANT_CLAIM=knowledge_tenant`, it maps to tenant + roles; the
 * subject-grants fallback is then not needed and the role claims win.
 */
import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import {
  createAuthenticator,
  DEFAULT_CLAIM_MAPPING,
  type ClaimMapping,
} from "../auth/index.js";
import { subjectGrantsResolver } from "./subject-grants.js";

const enabled = process.env.SENTINAL_TEST_ZITADEL === "1";

function zitadelEnv(): Record<string, string> {
  const path = process.env.SENTINAL_ZITADEL_ENV;
  if (!path) throw new Error("SENTINAL_ZITADEL_ENV is not set");
  return Object.fromEntries(
    readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.includes("="))
      .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]),
  );
}

describe.skipIf(!enabled)("Zitadel PAT introspection (live)", () => {
  const z = enabled ? zitadelEnv() : {};
  const auth = (mapping: ClaimMapping) =>
    createAuthenticator({
      modes: ["oidc"],
      bind: "127.0.0.1",
      oidc: {
        issuer: z.ZITADEL_ISSUER!,
        audience: z.ZITADEL_PROJECT_ID!,
        clientId: z.ZITADEL_CLIENT_ID,
        clientSecret: z.ZITADEL_CLIENT_SECRET,
        mapping,
      },
    });
  const req = (token: string) =>
    new Request("http://localhost/v1/projects", {
      headers: { authorization: `Bearer ${token}` },
    });
  const tenantMapping = {
    ...DEFAULT_CLAIM_MAPPING,
    tenantClaim: "knowledge_tenant",
  };

  it("should refuse a PAT under the default mapping (no resourceowner claim)", async () => {
    const p = await auth(DEFAULT_CLAIM_MAPPING).authenticate(
      req(z.ZITADEL_PAT!),
    );
    expect("tenantId" in p).toBe(false);
    if (!("tenantId" in p)) expect(p.description).toContain("tenant claim");
  });

  it("should map a PAT to tenant + roles with the knowledge_tenant claim", async () => {
    const p = await auth(tenantMapping).authenticate(req(z.ZITADEL_PAT!));
    if (!("tenantId" in p)) throw new Error(p.description);
    expect(p.tenantId).toBe(z.ZITADEL_ORG_ID!);
    expect(p.subject).toBe(z.ZITADEL_USER_ID!);
    expect(p.via).toBe("introspection");
    expect([...p.scopes]).toEqual(["knowledge:write"]);
  });

  it("should let the PAT's role claims win over a subject-grants entry", async () => {
    const resolveGrants = subjectGrantsResolver(
      new Map([
        [
          z.ZITADEL_USER_ID!,
          {
            tenant: z.ZITADEL_ORG_ID!,
            scopes: new Set(["knowledge:admin" as const]),
            namespaces: "*" as const,
            projects: "*" as const,
          },
        ],
      ]),
    );
    const p = await auth({ ...tenantMapping, resolveGrants }).authenticate(
      req(z.ZITADEL_PAT!),
    );
    if (!("tenantId" in p)) throw new Error(p.description);
    expect([...p.scopes]).toEqual(["knowledge:write"]);
  });

  it("should refuse an unknown opaque token", async () => {
    const p = await auth(tenantMapping).authenticate(req("not-a-real-pat"));
    expect("tenantId" in p).toBe(false);
  });
});
