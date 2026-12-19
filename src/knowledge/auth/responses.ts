/**
 * HTTP responses for authentication/authorization failures, and redaction
 * helpers so tokens never reach a log line.
 */
import type { AuthzDenial } from "./authorize.js";
import type { AuthFailure } from "./principal.js";

export const REALM = "sentinal-knowledge";

/** The exact body of an unknown project. Namespace/project denials reuse it (D9). */
export const PROJECT_NOT_FOUND_BODY = '{"error":"PROJECT_NOT_FOUND"}';

const JSON_HEADERS = { "content-type": "application/json" };

function quoted(value: string): string {
  // RFC 6750 auth-param values are quoted-strings; keep them simple and safe.
  return value.replace(/["\\\r\n]/g, (c) => (c === '"' ? "'" : " "));
}

export function unauthorizedResponse(failure: AuthFailure): Response {
  if (failure.status === 503) {
    return new Response(
      JSON.stringify({
        error: "AUTH_UNAVAILABLE",
        detail: failure.description,
      }),
      { status: 503, headers: { ...JSON_HEADERS, "retry-after": "5" } },
    );
  }
  let challenge = `Bearer realm="${REALM}"`;
  if (failure.error) {
    challenge += `, error="${failure.error}", error_description="${quoted(failure.description)}"`;
  }
  return new Response(
    JSON.stringify({ error: "UNAUTHORIZED", detail: failure.description }),
    {
      status: 401,
      headers: { ...JSON_HEADERS, "www-authenticate": challenge },
    },
  );
}

/** 403 naming the missing grant. For project-scoped routes use `denialResponse`. */
export function forbiddenResponse(denial: AuthzDenial): Response {
  const headers: Record<string, string> = { ...JSON_HEADERS };
  if (denial.kind === "scope") {
    headers["www-authenticate"] =
      `Bearer realm="${REALM}", error="insufficient_scope", scope="${quoted(denial.missing)}"`;
  }
  return new Response(
    JSON.stringify({ error: "FORBIDDEN", missing: denial.missing }),
    {
      status: 403,
      headers,
    },
  );
}

export function notFoundResponse(): Response {
  return new Response(PROJECT_NOT_FOUND_BODY, {
    status: 404,
    headers: JSON_HEADERS,
  });
}

/**
 * Render a denial on a project-scoped route: a missing scope is a 403, but a
 * namespace or project the caller cannot see is indistinguishable from an
 * unknown project (404, nothing named).
 */
export function denialResponse(denial: AuthzDenial): Response {
  return denial.kind === "scope"
    ? forbiddenResponse(denial)
    : notFoundResponse();
}

const SECRET_HEADERS = new Set(["authorization", "proxy-authorization"]);
const OPAQUE_HEADERS = new Set(["cookie", "set-cookie"]);

/** A loggable copy of request headers with credentials masked. */
export function redactAuthorization(
  headers: Headers | Record<string, string>,
): Record<string, string> {
  const entries: [string, string][] =
    headers instanceof Headers
      ? [...headers.entries()]
      : Object.entries(headers);
  const out: Record<string, string> = {};
  for (const [rawKey, value] of entries) {
    const key = rawKey.toLowerCase();
    if (SECRET_HEADERS.has(key)) {
      const scheme = value.trim().split(/\s+/)[0] ?? "";
      out[key] =
        scheme && scheme !== value.trim()
          ? `${scheme} [REDACTED]`
          : "[REDACTED]";
    } else if (OPAQUE_HEADERS.has(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = value;
    }
  }
  return out;
}

/** Mask bearer/basic credentials, static `skt_` tokens and JWT-shaped strings. */
export function redactSecrets(text: string): string {
  return text
    .replace(/\b(Bearer|Basic)\s+[^\s"',;]+/gi, "$1 [REDACTED]")
    .replace(/\bskt_[A-Za-z0-9_-]+/g, "skt_[REDACTED]")
    .replace(
      /\beyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*/g,
      "[REDACTED_JWT]",
    );
}
