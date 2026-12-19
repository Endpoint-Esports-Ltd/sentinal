/**
 * Authorization decisions for the knowledge server (master plan D5, D9).
 *
 * `authorize(principal, action, namespace, projectId)` — `namespace` is the
 * project's ASSIGNED namespace, resolved by the caller from
 * `project_assignments` (D9). A project's `displayName` is never an input.
 *
 * Denial kinds and how to render them (`denialResponse` in ./responses.js):
 * - `namespace` / `project`: the caller cannot see the project at all → render
 *   the same 404 `PROJECT_NOT_FOUND` as an unknown id (no existence leak).
 *   Visibility is therefore checked BEFORE scope, so a write to a project the
 *   caller cannot even read is a 404, never a revealing 403.
 * - `scope`: the caller can see the project but lacks the action → 403.
 *
 * Scope hierarchy: admin ⊇ write ⊇ read. ⛔ This hierarchy is about the API
 * surface only and never touches D11 visibility: `knowledge:admin` still cannot
 * read another author's `private` observations — the storage layer (Phase 2,
 * RLS + query filter) enforces that, not this module.
 *
 * ⛔ Never authorize by reading `principal.scopes` / `principal.namespaces`
 * directly — they do not include per-namespace `grants`.
 */
import type { Action, Principal, Scope } from "./principal.js";

export interface AuthzAllowed {
  ok: true;
}

export interface AuthzDenial {
  ok: false;
  status: 403;
  kind: "scope" | "namespace" | "project";
  /** The missing grant: a scope, a namespace name or a project id. Never echo
   *  `namespace`/`project` values to the client — see `denialResponse`. */
  missing: string;
}

export type AuthzResult = AuthzAllowed | AuthzDenial;

const RANK: Record<Action, number> = { read: 1, write: 2, admin: 3 };
const SCOPE_RANK: Record<Scope, number> = {
  "knowledge:read": 1,
  "knowledge:write": 2,
  "knowledge:admin": 3,
};

export function scopeFor(action: Action): Scope {
  return `knowledge:${action}` as Scope;
}

function allows(scopes: Iterable<Scope> | undefined, action: Action): boolean {
  if (!scopes) return false;
  for (const s of scopes) if (SCOPE_RANK[s] >= RANK[action]) return true;
  return false;
}

function inFlatNamespaces(p: Principal, namespace: string): boolean {
  return p.namespaces === "*" || p.namespaces.has(namespace);
}

/** Scopes that apply to `namespace`: global ones (if it is a flat namespace) plus grants. */
function scopesFor(p: Principal, namespace: string): Scope[] {
  const out: Scope[] = [];
  if (inFlatNamespaces(p, namespace)) out.push(...p.scopes);
  if (p.grants) {
    const exact = p.grants.get(namespace);
    const wild = p.grants.get("*");
    if (exact) out.push(...exact);
    if (wild) out.push(...wild);
  }
  return out;
}

function projectAllowed(p: Principal, projectId: string | undefined): boolean {
  return (
    projectId === undefined || p.projects === "*" || p.projects.has(projectId)
  );
}

export function authorize(
  principal: Principal,
  action: Action,
  namespace: string,
  projectId: string,
): AuthzResult {
  const scopes = scopesFor(principal, namespace);
  if (!allows(scopes, "read")) {
    return { ok: false, status: 403, kind: "namespace", missing: namespace };
  }
  if (!projectAllowed(principal, projectId)) {
    return { ok: false, status: 403, kind: "project", missing: projectId };
  }
  if (!allows(scopes, action)) {
    return { ok: false, status: 403, kind: "scope", missing: scopeFor(action) };
  }
  return { ok: true };
}

/**
 * Boolean form of `authorize`. Without `projectId` it answers at namespace
 * level (e.g. "may this caller write to namespace X" for assign-on-first-write).
 */
export function can(
  principal: Principal,
  action: Action,
  namespace: string,
  projectId?: string,
): boolean {
  return (
    allows(scopesFor(principal, namespace), action) &&
    projectAllowed(principal, projectId)
  );
}

/**
 * The subset of `candidates` the principal holds `action` on (and, with
 * `projectId`, for that project). `action` implies read (admin ⊇ write ⊇
 * read), so the result never names a namespace the caller cannot read.
 * The one filter behind `GET /v1/namespaces` and the D9 409, so the two
 * lists cannot drift.
 */
export function namespacesWith(
  principal: Principal,
  action: Action,
  candidates: Iterable<string>,
  projectId?: string,
): string[] {
  return [...candidates].filter((ns) => can(principal, action, ns, projectId));
}

/** The subset of `candidates` the principal can write to (D9 409 `PROJECT_UNASSIGNED`). */
export function writableNamespaces(
  principal: Principal,
  candidates: Iterable<string>,
  projectId?: string,
): string[] {
  return namespacesWith(principal, "write", candidates, projectId);
}
