import { describe, expect, it } from "bun:test";
import { authorize } from "./authorize.js";
import {
  DEFAULT_CLAIM_MAPPING,
  mapClaims,
  ZITADEL_ROLES_CLAIM,
  ZITADEL_TENANT_CLAIM,
} from "./claims.js";
import { isAuthFailure, type Principal } from "./principal.js";

const ORG = "org-123";
const PID = `pid1_${"d".repeat(64)}`;

function ok(r: ReturnType<typeof mapClaims>): Principal {
  if (isAuthFailure(r))
    throw new Error(`expected principal, got ${r.description}`);
  return r;
}

const base = { sub: "user-1", [ZITADEL_TENANT_CLAIM]: ORG };

describe("mapClaims — identity", () => {
  it("should take tenant from the Zitadel resource-owner claim by default", () => {
    const p = ok(mapClaims({ ...base, scope: "openid knowledge:read" }, "jwt"));
    expect(p).toMatchObject({ tenantId: ORG, subject: "user-1", via: "jwt" });
    expect(DEFAULT_CLAIM_MAPPING.tenantClaim).toBe(
      "urn:zitadel:iam:user:resourceowner:id",
    );
  });

  it("should fail when the tenant claim is missing or not a string", () => {
    expect(isAuthFailure(mapClaims({ sub: "u" }, "jwt"))).toBe(true);
    expect(
      isAuthFailure(mapClaims({ sub: "u", [ZITADEL_TENANT_CLAIM]: 5 }, "jwt")),
    ).toBe(true);
  });

  it("should fail without a subject and reject subjects that impersonate static tokens", () => {
    expect(
      isAuthFailure(mapClaims({ [ZITADEL_TENANT_CLAIM]: ORG }, "jwt")),
    ).toBe(true);
    expect(
      isAuthFailure(mapClaims({ ...base, sub: "token:ci-bot" }, "jwt")),
    ).toBe(true);
  });

  it("should honour custom tenant and subject claims", () => {
    const p = ok(
      mapClaims({ org: "acme", email: "a@b" }, "introspection", {
        ...DEFAULT_CLAIM_MAPPING,
        tenantClaim: "org",
        subjectClaim: "email",
      }),
    );
    expect(p).toMatchObject({
      tenantId: "acme",
      subject: "a@b",
      via: "introspection",
    });
  });
});

describe("mapClaims — scopes and namespaces", () => {
  it("should read scope strings and scp arrays, ignoring unknown scopes", () => {
    const p = ok(
      mapClaims(
        { ...base, scope: "openid knowledge:write", scp: ["knowledge:root"] },
        "jwt",
      ),
    );
    expect([...p.scopes]).toEqual(["knowledge:write"]);
    const q = ok(
      mapClaims({ ...base, scp: "knowledge:read knowledge:admin" }, "jwt"),
    );
    expect([...q.scopes].sort()).toEqual(["knowledge:admin", "knowledge:read"]);
  });

  it("should give no access when no namespace is granted", () => {
    const p = ok(mapClaims({ ...base, scope: "knowledge:admin" }, "jwt"));
    expect(p.namespaces).toEqual(new Set());
    expect(authorize(p, "read", "endpoint", PID).ok).toBe(false);
  });

  it("should read a namespaces claim, keeping only valid names", () => {
    const m = {
      ...DEFAULT_CLAIM_MAPPING,
      namespacesClaim: "knowledge_namespaces",
    };
    const p = ok(
      mapClaims(
        {
          ...base,
          scope: "knowledge:read",
          knowledge_namespaces: ["endpoint", "Bad NS", "*x"],
        },
        "jwt",
        m,
      ),
    );
    expect(p.namespaces).toEqual(new Set(["endpoint"]));
    const all = ok(mapClaims({ ...base, knowledge_namespaces: "*" }, "jwt", m));
    expect(all.namespaces).toBe("*");
  });

  it("should narrow to a projects claim, failing closed on invalid ids", () => {
    const m = { ...DEFAULT_CLAIM_MAPPING, projectsClaim: "knowledge_projects" };
    expect(
      ok(mapClaims({ ...base, knowledge_projects: [PID, "nope"] }, "jwt", m))
        .projects,
    ).toEqual(new Set([PID]));
    expect(
      ok(mapClaims({ ...base, knowledge_projects: ["nope"] }, "jwt", m))
        .projects,
    ).toEqual(new Set());
    expect(ok(mapClaims(base, "jwt", m)).projects).toBe("*");
  });
});

describe("mapClaims — role convention", () => {
  it("should map Zitadel object roles granted by the user's own org", () => {
    const p = ok(
      mapClaims(
        {
          ...base,
          [ZITADEL_ROLES_CLAIM]: {
            "knowledge:endpoint:write": { [ORG]: "acme.zitadel.cloud" },
            "knowledge:hcd:read": { [ORG]: "acme.zitadel.cloud" },
            "knowledge:read": { [ORG]: "acme.zitadel.cloud" },
            "unrelated:role": { [ORG]: "x" },
          },
        },
        "jwt",
      ),
    );
    expect([...p.scopes]).toEqual(["knowledge:read"]);
    expect(authorize(p, "write", "endpoint", PID).ok).toBe(true);
    expect(authorize(p, "read", "hcd", PID).ok).toBe(true);
    expect(authorize(p, "write", "hcd", PID)).toMatchObject({
      ok: false,
      kind: "scope",
    });
    expect(p.namespaces).toEqual(new Set());
  });

  it("should ignore roles granted by another organisation", () => {
    const p = ok(
      mapClaims(
        {
          ...base,
          [ZITADEL_ROLES_CLAIM]: {
            "knowledge:*:admin": { "org-other": "evil.zitadel.cloud" },
            "knowledge:admin": { "org-other": "evil.zitadel.cloud" },
          },
        },
        "jwt",
      ),
    );
    expect(p.scopes.size).toBe(0);
    expect(p.grants).toBeUndefined();
    expect(authorize(p, "read", "endpoint", PID).ok).toBe(false);
  });

  it("should accept string-array roles and the '*' namespace", () => {
    const m = { ...DEFAULT_CLAIM_MAPPING, rolesClaim: "roles" };
    const p = ok(
      mapClaims(
        { ...base, roles: ["knowledge:*:read", "knowledge:BAD:write", "x"] },
        "jwt",
        m,
      ),
    );
    expect(authorize(p, "read", "anything", PID).ok).toBe(true);
    expect(authorize(p, "write", "anything", PID).ok).toBe(false);
    expect(p.grants?.has("BAD")).toBeFalsy();
  });

  it("should respect a custom role prefix", () => {
    const m = {
      ...DEFAULT_CLAIM_MAPPING,
      rolesClaim: "roles",
      rolePrefix: "kb",
    };
    const p = ok(
      mapClaims(
        { ...base, roles: ["kb:endpoint:write", "knowledge:hcd:write"] },
        "jwt",
        m,
      ),
    );
    expect(authorize(p, "write", "endpoint", PID).ok).toBe(true);
    expect(authorize(p, "write", "hcd", PID).ok).toBe(false);
  });
});

describe("mapClaims — resolveGrants seam", () => {
  it("should let a resolver replace or extend the default grants", () => {
    const seen: unknown[] = [];
    const m = {
      ...DEFAULT_CLAIM_MAPPING,
      resolveGrants: (
        _claims: Record<string, unknown>,
        subject: string,
        ctx: { tenantId: string; defaults: unknown },
      ) => {
        seen.push({ subject, tenantId: ctx.tenantId, defaults: ctx.defaults });
        return {
          scopes: new Set(["knowledge:read" as const]),
          namespaces: new Set(["endpoint"]),
          projects: "*" as const,
        };
      },
    };
    const p = ok(mapClaims(base, "introspection", m));
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ subject: "user-1", tenantId: ORG });
    expect(authorize(p, "read", "endpoint", PID).ok).toBe(true);
  });
});
