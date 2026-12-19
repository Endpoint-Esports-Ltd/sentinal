import { describe, expect, it } from "bun:test";
import {
  authorize,
  can,
  namespacesWith,
  writableNamespaces,
} from "./authorize.js";
import {
  ALL_SCOPES,
  isAuthFailure,
  localPrincipal,
  type Principal,
  type Scope,
} from "./principal.js";

const PID_A = `pid1_${"a".repeat(64)}`;
const PID_B = `pid1_${"b".repeat(64)}`;

function principal(overrides: Partial<Principal> = {}): Principal {
  return {
    tenantId: "t1",
    subject: "alice",
    scopes: new Set<Scope>(["knowledge:read"]),
    namespaces: "*",
    projects: "*",
    via: "jwt",
    ...overrides,
  };
}

describe("localPrincipal", () => {
  it("should grant every scope on every namespace and project in the default tenant", () => {
    const p = localPrincipal();
    expect(p.tenantId).toBe("default");
    expect(p.via).toBe("none");
    expect([...p.scopes].sort()).toEqual([...ALL_SCOPES].sort());
    expect(p.namespaces).toBe("*");
    expect(p.projects).toBe("*");
    expect(authorize(p, "admin", "anything", PID_A)).toEqual({ ok: true });
  });

  it("should tell failures from principals", () => {
    expect(isAuthFailure(localPrincipal())).toBe(false);
    expect(
      isAuthFailure({
        ok: false,
        status: 401,
        error: "invalid_token",
        description: "x",
      }),
    ).toBe(true);
  });
});

describe("authorize — scope hierarchy", () => {
  it("should let admin imply write and read", () => {
    const p = principal({ scopes: new Set<Scope>(["knowledge:admin"]) });
    expect(authorize(p, "read", "ns", PID_A).ok).toBe(true);
    expect(authorize(p, "write", "ns", PID_A).ok).toBe(true);
    expect(authorize(p, "admin", "ns", PID_A).ok).toBe(true);
  });

  it("should let write imply read but not admin", () => {
    const p = principal({ scopes: new Set<Scope>(["knowledge:write"]) });
    expect(authorize(p, "read", "ns", PID_A).ok).toBe(true);
    expect(authorize(p, "write", "ns", PID_A).ok).toBe(true);
    expect(authorize(p, "admin", "ns", PID_A)).toEqual({
      ok: false,
      status: 403,
      kind: "scope",
      missing: "knowledge:admin",
    });
  });

  it("should deny write to a read-only principal with kind scope", () => {
    const p = principal();
    expect(authorize(p, "write", "ns", PID_A)).toMatchObject({
      ok: false,
      kind: "scope",
      missing: "knowledge:write",
    });
  });
});

describe("authorize — namespaces and projects", () => {
  it("should deny a namespace outside the grant with kind namespace (rendered as 404)", () => {
    const p = principal({
      scopes: new Set<Scope>(["knowledge:write"]),
      namespaces: new Set(["endpoint"]),
    });
    expect(authorize(p, "write", "endpoint", PID_A).ok).toBe(true);
    expect(authorize(p, "read", "hcd", PID_A)).toMatchObject({
      ok: false,
      kind: "namespace",
    });
  });

  it("should check namespace visibility before scope so a write to an unreadable namespace never yields 403", () => {
    const p = principal({
      scopes: new Set<Scope>(["knowledge:read"]),
      namespaces: new Set(["a"]),
    });
    expect(authorize(p, "write", "b", PID_A)).toMatchObject({
      kind: "namespace",
    });
  });

  it("should deny a project outside the allowlist with kind project", () => {
    const p = principal({ projects: new Set([PID_A]) });
    expect(authorize(p, "read", "ns", PID_A).ok).toBe(true);
    expect(authorize(p, "read", "ns", PID_B)).toMatchObject({
      ok: false,
      kind: "project",
    });
  });

  it("should deny everything to a principal with no scopes", () => {
    const p = principal({ scopes: new Set<Scope>() });
    expect(authorize(p, "read", "ns", PID_A).ok).toBe(false);
  });
});

describe("authorize — per-namespace grants", () => {
  const p = principal({
    scopes: new Set<Scope>(),
    namespaces: new Set<string>(),
    grants: new Map([
      ["endpoint", new Set<Scope>(["knowledge:write"])],
      ["hcd", new Set<Scope>(["knowledge:read"])],
    ]),
  });

  it("should allow write on the namespace granted write", () => {
    expect(authorize(p, "write", "endpoint", PID_A).ok).toBe(true);
  });

  it("should not let a write grant on one namespace leak to another", () => {
    expect(authorize(p, "read", "hcd", PID_A).ok).toBe(true);
    expect(authorize(p, "write", "hcd", PID_A)).toMatchObject({
      ok: false,
      kind: "scope",
      missing: "knowledge:write",
    });
  });

  it("should keep the flat contract fields fail-closed (no global scopes, no flat namespaces)", () => {
    const naive = (ns: string) =>
      p.scopes.has("knowledge:write") &&
      (p.namespaces === "*" || p.namespaces.has(ns));
    expect(naive("hcd")).toBe(false);
    expect(naive("endpoint")).toBe(false);
  });

  it("should treat a '*' grant key as all namespaces", () => {
    const q = principal({
      scopes: new Set<Scope>(),
      namespaces: new Set<string>(),
      grants: new Map([["*", new Set<Scope>(["knowledge:read"])]]),
    });
    expect(authorize(q, "read", "anything", PID_A).ok).toBe(true);
    expect(authorize(q, "write", "anything", PID_A).ok).toBe(false);
  });

  it("should combine global scopes on flat namespaces with grants elsewhere", () => {
    const q = principal({
      scopes: new Set<Scope>(["knowledge:write"]),
      namespaces: new Set(["a"]),
      grants: new Map([["b", new Set<Scope>(["knowledge:read"])]]),
    });
    expect(authorize(q, "write", "a", PID_A).ok).toBe(true);
    expect(authorize(q, "read", "b", PID_A).ok).toBe(true);
    expect(authorize(q, "write", "b", PID_A).ok).toBe(false);
  });
});

describe("can / writableNamespaces", () => {
  it("should list only namespaces the principal can write to", () => {
    const p = principal({
      scopes: new Set<Scope>(["knowledge:read"]),
      namespaces: "*",
      grants: new Map([["endpoint", new Set<Scope>(["knowledge:write"])]]),
    });
    expect(can(p, "write", "endpoint")).toBe(true);
    expect(can(p, "write", "hcd")).toBe(false);
    expect(can(p, "write", "endpoint", PID_A)).toBe(true);
    const limited = { ...p, projects: new Set([PID_A]) };
    expect(can(limited, "write", "endpoint", PID_B)).toBe(false);
    expect(can(limited, "write", "endpoint")).toBe(true);
    expect(writableNamespaces(p, ["hcd", "endpoint", "default"])).toEqual([
      "endpoint",
    ]);
  });
});

describe("namespacesWith", () => {
  it("should keep the candidates the principal holds the access on", () => {
    const p = principal({
      scopes: new Set<Scope>(["knowledge:read"]),
      namespaces: new Set(["default", "hcd"]),
      grants: new Map([
        ["endpoint", new Set<Scope>(["knowledge:admin"])],
        ["team-b", new Set<Scope>(["knowledge:write"])],
      ]),
    });
    const all = ["default", "endpoint", "hcd", "secret", "team-b"];
    expect(namespacesWith(p, "read", all)).toEqual([
      "default",
      "endpoint",
      "hcd",
      "team-b",
    ]);
    expect(namespacesWith(p, "write", all)).toEqual(["endpoint", "team-b"]);
    expect(namespacesWith(p, "admin", all)).toEqual(["endpoint"]);
    expect(writableNamespaces(p, all)).toEqual(namespacesWith(p, "write", all));
  });

  it("should apply a project-restricted token's projects", () => {
    const p = principal({
      scopes: new Set<Scope>(["knowledge:write"]),
      projects: new Set([PID_A]),
    });
    expect(namespacesWith(p, "write", ["default"], PID_A)).toEqual(["default"]);
    expect(namespacesWith(p, "write", ["default"], PID_B)).toEqual([]);
  });

  it("should honour a wildcard grant", () => {
    const p = principal({
      scopes: new Set<Scope>(),
      namespaces: new Set(),
      grants: new Map([["*", new Set<Scope>(["knowledge:write"])]]),
    });
    expect(namespacesWith(p, "write", ["a", "b"])).toEqual(["a", "b"]);
    expect(namespacesWith(p, "admin", ["a", "b"])).toEqual([]);
  });
});
