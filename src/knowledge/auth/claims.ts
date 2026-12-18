/**
 * Map verified OIDC claims (JWT or introspection) to a `Principal`.
 *
 * Claim names are literal keys — Zitadel claims contain `:` and `.`, so there
 * is no dot-path traversal.
 *
 * - Tenant: `tenantClaim` (default Zitadel `urn:zitadel:iam:user:resourceowner:id`). Required.
 * - Subject: `subjectClaim` (default `sub`). Required; must not start with
 *   `token:` (reserved for static tokens, D11 author attribution).
 * - Global scopes: `scope` (space string), `scp` (string or array), optional
 *   `scopesClaim`, and global roles `<prefix>:read|write|admin`. They apply to
 *   the namespaces from `namespacesClaim` ("*" or a list); absent → none.
 * - Per-namespace grants: roles `<prefix>:<namespace>:<action>` (namespace
 *   `*` = all) → `Principal.grants`.
 * - Roles come from `rolesClaim` (default Zitadel
 *   `urn:zitadel:iam:org:project:roles`) as a string array, or Zitadel's
 *   `{ role: { orgId: domain } }` object — where a role counts ONLY if its org
 *   map contains the principal's tenant (a role granted by another org never
 *   leaks into the user's home tenant). Non-object values in the object form
 *   are ignored.
 * - Projects: optional `projectsClaim` list; absent → all, present → only the
 *   valid ids in it (all invalid → none).
 *
 * Seam: `resolveGrants(claims, subject, ctx)` may replace or extend the
 * default grants (e.g. a subject→grants fallback for PATs whose
 * introspection lacks role claims — Phase 4, only if a real Zitadel needs it).
 */
import {
  authFailure,
  NAMESPACE_RE,
  PROJECT_ID_RE,
  type Action,
  type AuthFailure,
  type Principal,
  type Scope,
} from "./principal.js";
import type { JwtClaims } from "./jws.js";

export const ZITADEL_TENANT_CLAIM = "urn:zitadel:iam:user:resourceowner:id";
export const ZITADEL_ROLES_CLAIM = "urn:zitadel:iam:org:project:roles";

export interface ResolvedGrants {
  scopes: Set<Scope>;
  namespaces: "*" | Set<string>;
  projects: "*" | Set<string>;
  grants?: ReadonlyMap<string, ReadonlySet<Scope>>;
}

export interface ResolveGrantsContext {
  tenantId: string;
  mapping: ClaimMapping;
  /** What the default mapping produced; a resolver may return it, extend it or replace it. */
  defaults: ResolvedGrants;
}

export type ResolveGrants = (
  claims: JwtClaims,
  subject: string,
  ctx: ResolveGrantsContext,
) => ResolvedGrants;

export interface ClaimMapping {
  tenantClaim: string;
  subjectClaim: string;
  scopesClaim?: string;
  rolesClaim?: string;
  namespacesClaim?: string;
  projectsClaim?: string;
  rolePrefix: string;
  resolveGrants?: ResolveGrants;
}

export const DEFAULT_CLAIM_MAPPING: ClaimMapping = {
  tenantClaim: ZITADEL_TENANT_CLAIM,
  subjectClaim: "sub",
  rolesClaim: ZITADEL_ROLES_CLAIM,
  rolePrefix: "knowledge",
};

const ACTIONS: readonly Action[] = ["read", "write", "admin"];
const MAX_CLAIM_ITEMS = 256;

function words(value: unknown): string[] {
  if (typeof value === "string") return value.split(/\s+/).filter(Boolean);
  if (Array.isArray(value))
    return value.filter((v): v is string => typeof v === "string");
  return [];
}

function asScope(value: string): Scope | null {
  return value === "knowledge:read" ||
    value === "knowledge:write" ||
    value === "knowledge:admin"
    ? value
    : null;
}

function roleNames(value: unknown, tenantId: string): string[] {
  if (Array.isArray(value)) return words(value).slice(0, MAX_CLAIM_ITEMS);
  if (!value || typeof value !== "object") return [];
  return Object.entries(value as Record<string, unknown>)
    .filter(
      ([, orgs]) =>
        orgs !== null &&
        typeof orgs === "object" &&
        !Array.isArray(orgs) &&
        Object.prototype.hasOwnProperty.call(orgs, tenantId),
    )
    .map(([role]) => role)
    .slice(0, MAX_CLAIM_ITEMS);
}

function defaultGrants(
  claims: JwtClaims,
  tenantId: string,
  m: ClaimMapping,
): ResolvedGrants {
  const scopes = new Set<Scope>();
  const scopeSources = [
    claims.scope,
    claims.scp,
    m.scopesClaim ? claims[m.scopesClaim] : undefined,
  ];
  for (const source of scopeSources) {
    for (const w of words(source).slice(0, MAX_CLAIM_ITEMS)) {
      const s = asScope(w);
      if (s) scopes.add(s);
    }
  }

  const grants = new Map<string, Set<Scope>>();
  const roles = m.rolesClaim ? roleNames(claims[m.rolesClaim], tenantId) : [];
  for (const role of roles) {
    const parts = role.split(":");
    if (parts[0] !== m.rolePrefix) continue;
    if (parts.length === 2 && ACTIONS.includes(parts[1] as Action)) {
      scopes.add(`knowledge:${parts[1]}` as Scope);
    } else if (parts.length === 3 && ACTIONS.includes(parts[2] as Action)) {
      const ns = parts[1]!;
      if (ns !== "*" && !NAMESPACE_RE.test(ns)) continue;
      const set = grants.get(ns) ?? new Set<Scope>();
      set.add(`knowledge:${parts[2]}` as Scope);
      grants.set(ns, set);
    }
  }

  let namespaces: "*" | Set<string> = new Set();
  if (m.namespacesClaim) {
    const raw = claims[m.namespacesClaim];
    if (
      raw === "*" ||
      (Array.isArray(raw) && raw.length === 1 && raw[0] === "*")
    ) {
      namespaces = "*";
    } else {
      namespaces = new Set(words(raw).filter((n) => NAMESPACE_RE.test(n)));
    }
  }

  let projects: "*" | Set<string> = "*";
  if (m.projectsClaim && claims[m.projectsClaim] !== undefined) {
    projects = new Set(
      words(claims[m.projectsClaim]).filter((p) => PROJECT_ID_RE.test(p)),
    );
  }

  return grants.size > 0
    ? { scopes, namespaces, projects, grants }
    : { scopes, namespaces, projects };
}

export function mapClaims(
  claims: JwtClaims,
  via: "jwt" | "introspection",
  mapping: ClaimMapping = DEFAULT_CLAIM_MAPPING,
): Principal | AuthFailure {
  const tenantId = claims[mapping.tenantClaim];
  if (
    typeof tenantId !== "string" ||
    tenantId.length === 0 ||
    tenantId.length > 128
  ) {
    return authFailure(`token lacks the tenant claim ${mapping.tenantClaim}`);
  }
  const subject = claims[mapping.subjectClaim];
  if (
    typeof subject !== "string" ||
    subject.length === 0 ||
    subject.length > 256
  ) {
    return authFailure(`token lacks the subject claim ${mapping.subjectClaim}`);
  }
  if (subject.startsWith("token:"))
    return authFailure("subject uses a reserved prefix");

  const defaults = defaultGrants(claims, tenantId, mapping);
  const resolved = mapping.resolveGrants
    ? mapping.resolveGrants(claims, subject, { tenantId, mapping, defaults })
    : defaults;

  const principal: Principal = {
    tenantId,
    subject,
    scopes: resolved.scopes,
    namespaces: resolved.namespaces,
    projects: resolved.projects,
    via,
  };
  if (resolved.grants && resolved.grants.size > 0)
    principal.grants = resolved.grants;
  return principal;
}
