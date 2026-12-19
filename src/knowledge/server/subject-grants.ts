/**
 * Subject → grants fallback (Phase 4 Task 14, `OIDC_SUBJECT_GRANTS_FILE`):
 * a `ClaimMapping.resolveGrants` for OIDC tokens whose claims carry no
 * roles — e.g. a Zitadel PAT of a project with role assertion turned off.
 *
 * - Role/scope claims win: the file is consulted only when the claims
 *   produced no scope and no per-namespace grant.
 * - An entry applies only when its `tenant` equals the token's tenant; an
 *   unmapped subject keeps the empty defaults (fail closed: no scope).
 * - The tenant itself is NOT supplied here: `mapClaims` refuses a token
 *   without the tenant claim before any resolver runs. For Zitadel PATs
 *   (whose introspection lacks `urn:zitadel:iam:user:resourceowner:id`)
 *   an action adds a `knowledge_tenant` claim — see
 *   `tests/load/zitadel/bootstrap.sh` and `OIDC_TENANT_CLAIM`.
 *
 * File: `{"version":1,"subjects":{"<sub>":{"tenant":"…","scopes":[…],
 * "namespaces":[…]|"*","projects":[…]|"*"}}}`. Read once at startup;
 * errors name the path only, never the content.
 */
import { readFileSync } from "node:fs";
import {
  NAMESPACE_RE,
  PROJECT_ID_RE,
  type ResolveGrants,
  type ResolvedGrants,
  type Scope,
} from "../auth/index.js";

const SCOPES: readonly Scope[] = [
  "knowledge:read",
  "knowledge:write",
  "knowledge:admin",
];
const MAX_SUBJECTS = 10_000;

export interface SubjectGrant extends ResolvedGrants {
  tenant: string;
}

function fail(why: string): never {
  throw new Error(`invalid subject grants: ${why}`);
}

function idSet(raw: unknown, re: RegExp, what: string): "*" | Set<string> {
  if (raw === undefined || raw === "*") return "*";
  if (!Array.isArray(raw)) fail(`${what} must be "*" or a list`);
  for (const v of raw) {
    if (typeof v !== "string" || !re.test(v)) fail(`bad ${what} entry`);
  }
  return new Set(raw as string[]);
}

export function parseSubjectGrants(text: string): Map<string, SubjectGrant> {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    fail("not JSON");
  }
  const d = doc as { version?: unknown; subjects?: unknown };
  if (!d || typeof d !== "object" || d.version !== 1) fail("version must be 1");
  if (
    !d.subjects ||
    typeof d.subjects !== "object" ||
    Array.isArray(d.subjects)
  )
    fail("subjects must be an object");
  const entries = Object.entries(d.subjects as Record<string, unknown>);
  if (entries.length > MAX_SUBJECTS) fail("too many subjects");
  const out = new Map<string, SubjectGrant>();
  for (const [subject, raw] of entries) {
    if (!subject || subject.length > 256 || subject.startsWith("token:"))
      fail("bad subject");
    const e = raw as Record<string, unknown>;
    if (!e || typeof e !== "object") fail("entry must be an object");
    if (typeof e.tenant !== "string" || !e.tenant || e.tenant.length > 128)
      fail("bad tenant");
    if (!Array.isArray(e.scopes)) fail("scopes must be a list");
    const scopes = new Set<Scope>();
    for (const s of e.scopes) {
      if (!SCOPES.includes(s as Scope)) fail("unknown scope");
      scopes.add(s as Scope);
    }
    out.set(subject, {
      tenant: e.tenant,
      scopes,
      namespaces: idSet(e.namespaces, NAMESPACE_RE, "namespace"),
      projects: idSet(e.projects, PROJECT_ID_RE, "project"),
    });
  }
  return out;
}

export function subjectGrantsResolver(
  entries: ReadonlyMap<string, SubjectGrant>,
): ResolveGrants {
  return (_claims, subject, { tenantId, defaults }) => {
    if (defaults.scopes.size > 0 || (defaults.grants?.size ?? 0) > 0)
      return defaults;
    const e = entries.get(subject);
    if (!e || e.tenant !== tenantId) return defaults;
    return {
      scopes: new Set(e.scopes),
      namespaces: e.namespaces === "*" ? "*" : new Set(e.namespaces),
      projects: e.projects === "*" ? "*" : new Set(e.projects),
    };
  };
}

/** Read and parse the file; throws with the path (never the content). */
export function loadSubjectGrants(path: string): ResolveGrants {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (e) {
    const code = (e as { code?: string }).code ?? "read error";
    throw new Error(`cannot read subject grants file ${path} (${code})`, {
      cause: e,
    });
  }
  try {
    return subjectGrantsResolver(parseSubjectGrants(text));
  } catch (e) {
    throw new Error(`${path}: ${(e as Error).message}`, { cause: e });
  }
}
