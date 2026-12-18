import { describe, expect, it } from "bun:test";
import {
  denialResponse,
  forbiddenResponse,
  notFoundResponse,
  PROJECT_NOT_FOUND_BODY,
  redactAuthorization,
  redactSecrets,
  unauthorizedResponse,
} from "./responses.js";

describe("unauthorizedResponse", () => {
  it("should send 401 with an RFC 6750 Bearer challenge naming the error", async () => {
    const r = unauthorizedResponse({
      ok: false,
      status: 401,
      error: "invalid_token",
      description: 'token "expired"',
    });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toBe(
      'Bearer realm="sentinal-knowledge", error="invalid_token", error_description="token \'expired\'"',
    );
    expect(await r.json()).toEqual({
      error: "UNAUTHORIZED",
      detail: 'token "expired"',
    });
  });

  it("should omit the error attribute when no credentials were sent", () => {
    const r = unauthorizedResponse({
      ok: false,
      status: 401,
      description: "missing bearer token",
    });
    expect(r.headers.get("www-authenticate")).toBe(
      'Bearer realm="sentinal-knowledge"',
    );
  });

  it("should send 503 with Retry-After for an unavailable IdP", async () => {
    const r = unauthorizedResponse({
      ok: false,
      status: 503,
      error: "temporarily_unavailable",
      description: "introspection unavailable",
    });
    expect(r.status).toBe(503);
    expect(r.headers.get("retry-after")).toBe("5");
    expect(((await r.json()) as { error: string }).error).toBe(
      "AUTH_UNAVAILABLE",
    );
  });
});

describe("forbidden / not found", () => {
  it("should name the missing scope in a 403", async () => {
    const r = forbiddenResponse({
      ok: false,
      status: 403,
      kind: "scope",
      missing: "knowledge:write",
    });
    expect(r.status).toBe(403);
    expect(r.headers.get("www-authenticate")).toContain(
      'error="insufficient_scope"',
    );
    expect(r.headers.get("www-authenticate")).toContain(
      'scope="knowledge:write"',
    );
    expect(await r.json()).toEqual({
      error: "FORBIDDEN",
      missing: "knowledge:write",
    });
  });

  it("should render namespace and project denials exactly like an unknown project", async () => {
    const unknown = await notFoundResponse().text();
    for (const kind of ["namespace", "project"] as const) {
      const r = denialResponse({
        ok: false,
        status: 403,
        kind,
        missing: "secret-ns",
      });
      expect(r.status).toBe(404);
      const body = await r.text();
      expect(body).toBe(unknown);
      expect(body).toBe(PROJECT_NOT_FOUND_BODY);
      expect(body).not.toContain("secret-ns");
    }
  });

  it("should render a scope denial as 403", () => {
    const r = denialResponse({
      ok: false,
      status: 403,
      kind: "scope",
      missing: "knowledge:admin",
    });
    expect(r.status).toBe(403);
  });
});

describe("redaction", () => {
  it("should redact authorization-like headers", () => {
    const h = new Headers({
      Authorization: "Bearer abc.def.ghi",
      "Proxy-Authorization": "Basic dXNlcjpwYXNz",
      Cookie: "s=1",
      "X-Other": "keep",
    });
    expect(redactAuthorization(h)).toEqual({
      authorization: "Bearer [REDACTED]",
      "proxy-authorization": "Basic [REDACTED]",
      cookie: "[REDACTED]",
      "x-other": "keep",
    });
  });

  it("should mask bearer values, static tokens and JWT-shaped strings in free text", () => {
    const jwt = "eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJ4In0.c2ln";
    const out = redactSecrets(
      `Authorization: Bearer secret123 and skt_AbC-123_xyz and ${jwt} and Basic dXNlcjpwYXNz`,
    );
    expect(out).not.toContain("secret123");
    expect(out).not.toContain("skt_AbC-123_xyz");
    expect(out).not.toContain(jwt);
    expect(out).not.toContain("dXNlcjpwYXNz");
  });
});
