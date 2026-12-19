/**
 * Project resolution for every `/v1/projects/{id}/…` route (D9):
 * malformed id → 404; assignment lookup → `authorize` → `denialResponse`
 * (a namespace or project the caller cannot see is the same 404 as an
 * unknown project; only a missing scope is a 403).
 *
 * An ALIAS id (D6 renames, Phase 4) resolves to its canonical id first —
 * one hop, before anything else — and every route then works on the
 * canonical project (`ps.projectId`).
 *
 * Writes to an UNASSIGNED project assign it first. Every check passes the
 * project id (`can(p, "write", ns, projectId)`), so a principal narrowed to
 * certain projects can neither claim nor discover others. D9 order:
 *   0. namespace rules (assignment-rules.ts) that match the project:
 *      one match → assign there if writable, else 404 (no squatting);
 *      several → 409 PROJECT_UNASSIGNED listing only the writable matches
 *      (404 when none is writable); the hint never overrides a rule;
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
import { evaluateRules } from "./assignment-rules.js";
import { errorResponse } from "./http.js";
import type { ServerStorage } from "./storage/server-types.js";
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

/** The canonical id of an alias (one hop), else the id itself. */
export async function canonicalId(
  storage: ServerStorage,
  scope: Scope,
  projectId: string,
): Promise<string> {
  return (
    (await storage.resolveAliases(scope, [projectId])).get(projectId) ??
    projectId
  );
}

export type RuleVerdict =
  | { kind: "none" }
  | { kind: "assign"; namespace: string }
  | { kind: "blocked" }
  | { kind: "conflict"; writable: string[] };

/**
 * D9 rule step for an unassigned project. `blocked` renders as the generic
 * 404 and `conflict` lists writable matches only, so a namespace the caller
 * cannot write is never named.
 */
export async function ruleVerdict(
  storage: ServerStorage,
  p: Principal,
  projectId: string,
  displayName: string | undefined,
): Promise<RuleVerdict> {
  const rules = await storage.getRules(scopeOf(p));
  const matched = evaluateRules(rules, projectId, displayName);
  if (matched.length === 0) return { kind: "none" };
  const writable = matched.filter((ns) => can(p, "write", ns, projectId));
  if (matched.length === 1) {
    return writable.length === 1
      ? { kind: "assign", namespace: matched[0]! }
      : { kind: "blocked" };
  }
  return writable.length === 0
    ? { kind: "blocked" }
    : { kind: "conflict", writable };
}

export function unassignedConflict(writable: string[]): Response {
  return errorResponse("PROJECT_UNASSIGNED", 409, {
    writableNamespaces: writable,
  });
}

export interface ResolveOptions {
  /** Assign an unassigned project (observation create only). */
  assign?: boolean;
  /** Assign-on-first-write hint. */
  hint?: string;
  displayName?: string;
}

export async function resolveProject(
  storage: ServerStorage,
  p: Principal,
  requestedId: string,
  action: Action,
  opts: ResolveOptions = {},
): Promise<Access> {
  if (!PROJECT_ID_RE.test(requestedId)) {
    return { ok: false, res: notFoundResponse() };
  }
  const scope = scopeOf(p);
  const projectId = await canonicalId(storage, scope, requestedId);
  const assigned = await storage.getAssignment(scope, projectId);
  if (assigned) return allowed(p, action, assigned, projectId);
  if (action !== "write" || !opts.assign) {
    return { ok: false, res: notFoundResponse() };
  }

  await ensureTenantOnce(storage, scope);
  const rule = await ruleVerdict(storage, p, projectId, opts.displayName);
  if (rule.kind === "blocked") return { ok: false, res: notFoundResponse() };
  if (rule.kind === "conflict") {
    return { ok: false, res: unassignedConflict(rule.writable) };
  }
  if (rule.kind === "assign") {
    const r = await storage.assign(
      scope,
      projectId,
      rule.namespace,
      opts.displayName,
    );
    return allowed(p, action, r.namespace, projectId);
  }
  const existing = await storage.listNamespaces(scope);
  const writable = existing.filter((ns) => can(p, "write", ns, projectId));
  let target: string | undefined;
  if (opts.hint && writable.includes(opts.hint)) target = opts.hint;
  else if (writable.length === 1) target = writable[0];
  else if (writable.length > 1) {
    return { ok: false, res: unassignedConflict(writable) };
  }
  if (!target) return { ok: false, res: notFoundResponse() };
  const r = await storage.assign(scope, projectId, target, opts.displayName);
  // A concurrent assignment may have won: authorize against the winner.
  return allowed(p, action, r.namespace, projectId);
}
