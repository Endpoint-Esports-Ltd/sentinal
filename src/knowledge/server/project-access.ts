/**
 * Project resolution for every `/v1/projects/{id}/…` route (D9):
 * malformed id → 404; assignment lookup → `authorize` → `denialResponse`
 * (a namespace or project the caller cannot see is the same 404 as an
 * unknown project; only a missing scope is a 403).
 *
 * Writes to an UNASSIGNED project assign it first. Every check passes the
 * project id (`can(p, "write", ns, projectId)`), so a principal narrowed to
 * certain projects can neither claim nor discover others:
 *   1. a `namespace` hint the caller can write → assign there (an unknown
 *      or unwritable hint counts as no hint and is never echoed);
 *   2. exactly one writable existing namespace → assign there;
 *   3. several → 409 PROJECT_UNASSIGNED listing only writable ones;
 *   4. none → 404.
 */
import type { Action, Principal } from "../auth/index.js";
import {
  PROJECT_ID_RE,
  authorize,
  can,
  denialResponse,
  notFoundResponse,
} from "../auth/index.js";
import { errorResponse } from "./http.js";
import type { KnowledgeStorage, ProjectScope, Scope } from "./storage/types.js";

export type Access =
  { ok: true; ps: ProjectScope } | { ok: false; res: Response };

const ensured = new WeakMap<KnowledgeStorage, Set<string>>();

/** `ensureTenant` once per tenant per process (it is idempotent anyway). */
export async function ensureTenantOnce(
  storage: KnowledgeStorage,
  scope: Scope,
): Promise<void> {
  let seen = ensured.get(storage);
  if (!seen) {
    seen = new Set();
    ensured.set(storage, seen);
  }
  if (seen.has(scope.tenantId)) return;
  await storage.ensureTenant(scope);
  seen.add(scope.tenantId);
}

export function scopeOf(p: Principal): Scope {
  return { tenantId: p.tenantId, subject: p.subject };
}

function allowed(
  p: Principal,
  action: Action,
  namespace: string,
  projectId: string,
): Access {
  const verdict = authorize(p, action, namespace, projectId);
  if (!verdict.ok) return { ok: false, res: denialResponse(verdict) };
  return {
    ok: true,
    ps: { tenantId: p.tenantId, subject: p.subject, projectId, namespace },
  };
}

export interface ResolveOptions {
  /** Assign an unassigned project (observation create only). */
  assign?: boolean;
  /** Assign-on-first-write hint. */
  hint?: string;
  displayName?: string;
}

export async function resolveProject(
  storage: KnowledgeStorage,
  p: Principal,
  projectId: string,
  action: Action,
  opts: ResolveOptions = {},
): Promise<Access> {
  if (!PROJECT_ID_RE.test(projectId)) {
    return { ok: false, res: notFoundResponse() };
  }
  const scope = scopeOf(p);
  const assigned = await storage.getAssignment(scope, projectId);
  if (assigned) return allowed(p, action, assigned, projectId);
  if (action !== "write" || !opts.assign) {
    return { ok: false, res: notFoundResponse() };
  }

  await ensureTenantOnce(storage, scope);
  const existing = await storage.listNamespaces(scope);
  const writable = existing.filter((ns) => can(p, "write", ns, projectId));
  let target: string | undefined;
  if (opts.hint && writable.includes(opts.hint)) target = opts.hint;
  else if (writable.length === 1) target = writable[0];
  else if (writable.length > 1) {
    return {
      ok: false,
      res: errorResponse("PROJECT_UNASSIGNED", 409, {
        writableNamespaces: writable,
      }),
    };
  }
  if (!target) return { ok: false, res: notFoundResponse() };
  const r = await storage.assign(scope, projectId, target, opts.displayName);
  // A concurrent assignment may have won: authorize against the winner.
  return allowed(p, action, r.namespace, projectId);
}
