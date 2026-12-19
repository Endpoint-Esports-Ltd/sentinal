/**
 * Namespace administration (Phase 4, D9): namespaces, their auto-assignment
 * rules and assignments, project moves, one-hop aliases (D6 renames) and the
 * audit log. Every mutation is audit-logged by storage with the caller as
 * actor.
 *
 * Authorization is `can(p, "admin", ns)` on the namespace concerned; a move
 * needs admin on BOTH source and target; an alias needs admin on the
 * canonical project's namespace and on every namespace whose rule reserves
 * the alias id. A namespace the caller cannot read is never named: a
 * project in one is the generic 404, a target namespace is
 * `NAMESPACE_NOT_FOUND`, a reserved alias id is the generic `ALIAS_CONFLICT`.
 */
import type { Principal } from "../../auth/index.js";
import {
  NAMESPACE_RE,
  PROJECT_ID_RE,
  can,
  notFoundResponse,
} from "../../auth/index.js";
import {
  AliasRequestSchema,
  MoveRequestSchema,
  NamespaceRulesSchema,
} from "../../protocol/server-admin.js";
import type { Route, RouteCtx } from "../app.js";
import { evaluateRules } from "../assignment-rules.js";
import { errorResponse, json, parseBody } from "../http.js";
import { canonicalId, ensureTenantOnce, scopeOf } from "../project-access.js";

const AUDIT_DEFAULT_LIMIT = 100;
const AUDIT_MAX_LIMIT = 500;

/**
 * Whether a wildcard (flat `*` or a `*` grant) gives admin everywhere —
 * asked with a name no namespace can have, so only wildcards answer.
 */
const adminEverywhere = (p: Principal) => can(p, "admin", "\u0000");

const forbidden = () => errorResponse("FORBIDDEN", 403);
const nsNotFound = () => errorResponse("NAMESPACE_NOT_FOUND", 404);
const aliasConflict = () => errorResponse("ALIAS_CONFLICT", 409);

/** The `{ns}` path param, or null when malformed. */
function nsParam(ctx: RouteCtx): string | null {
  const ns = ctx.params.ns!;
  return NAMESPACE_RE.test(ns) ? ns : null;
}

/** Validates the param and admin on it; returns the name or a response. */
function adminNs(ctx: RouteCtx): string | Response {
  const ns = nsParam(ctx);
  if (!ns) return nsNotFound();
  return can(ctx.principal, "admin", ns) ? ns : forbidden();
}

async function prepare(ctx: RouteCtx) {
  const scope = scopeOf(ctx.principal);
  await ensureTenantOnce(ctx.deps.storage, scope);
  return scope;
}

const namespaceRoutes: Route[] = [
  {
    method: "GET",
    path: /^\/v1\/admin\/namespaces$/,
    async handle(ctx) {
      const p = ctx.principal;
      const info = await ctx.deps.storage.namespaceInfo(await prepare(ctx));
      return json({
        namespaces: info
          .filter((n) => can(p, "read", n.name))
          .map((n) => {
            if (can(p, "admin", n.name)) return n;
            const { rules: _r, ...rest } = n;
            return rest;
          }),
      });
    },
  },
  {
    method: "PUT",
    path: /^\/v1\/admin\/namespaces\/(?<ns>[^/]+)$/,
    async handle(ctx) {
      const ns = adminNs(ctx);
      if (typeof ns !== "string") return ns;
      const r = await ctx.deps.storage.createNamespace(await prepare(ctx), ns);
      return r === "created"
        ? json({ name: ns, status: "created" }, 201)
        : errorResponse("NAMESPACE_EXISTS", 409);
    },
  },
  {
    method: "DELETE",
    path: /^\/v1\/admin\/namespaces\/(?<ns>[^/]+)$/,
    async handle(ctx) {
      const ns = adminNs(ctx);
      if (typeof ns !== "string") return ns;
      const r = await ctx.deps.storage.deleteNamespace(await prepare(ctx), ns);
      switch (r) {
        case "deleted":
          return json({ name: ns, status: "deleted" });
        case "not_found":
          return nsNotFound();
        case "not_empty":
          return errorResponse("NAMESPACE_NOT_EMPTY", 409);
        case "protected":
          return errorResponse("INVALID_REQUEST", 400, {
            detail: "the default namespace cannot be deleted",
          });
      }
    },
  },
  {
    method: "PUT",
    path: /^\/v1\/admin\/namespaces\/(?<ns>[^/]+)\/rules$/,
    async handle(ctx) {
      const ns = adminNs(ctx);
      if (typeof ns !== "string") return ns;
      const body = await parseBody(ctx.req, NamespaceRulesSchema);
      if (!body.ok) return body.res;
      const r = await ctx.deps.storage.setRules(
        await prepare(ctx),
        ns,
        body.value,
      );
      return r === "ok" ? json({ name: ns, rules: body.value }) : nsNotFound();
    },
  },
  {
    method: "GET",
    path: /^\/v1\/admin\/namespaces\/(?<ns>[^/]+)\/projects$/,
    async handle(ctx) {
      const ns = adminNs(ctx);
      if (typeof ns !== "string") return ns;
      const projects = await ctx.deps.storage.listAssignments(
        await prepare(ctx),
        ns,
      );
      return json({ projects });
    },
  },
];

const moveRoute: Route = {
  method: "POST",
  path: /^\/v1\/projects\/(?<pid>[^/]+)\/move$/,
  async handle(ctx) {
    const requested = ctx.params.pid!;
    if (!PROJECT_ID_RE.test(requested)) return notFoundResponse();
    const body = await parseBody(ctx.req, MoveRequestSchema);
    if (!body.ok) return body.res;
    const p = ctx.principal;
    const { storage } = ctx.deps;
    const scope = await prepare(ctx);
    const pid = await canonicalId(storage, scope, requested);
    const from = await storage.getAssignment(scope, pid);
    if (!from) return notFoundResponse();
    // 403 only for a caller who can already see the project (like every
    // other admin route); otherwise the generic 404.
    if (!can(p, "admin", from, pid)) {
      return can(p, "read", from, pid) ? forbidden() : notFoundResponse();
    }
    const to = body.value.namespace;
    if (!can(p, "admin", to, pid)) {
      return can(p, "read", to) ? forbidden() : nsNotFound();
    }
    const r = await storage.moveProject(scope, pid, to);
    if (!("from" in r)) {
      return r.status === "no_namespace" ? nsNotFound() : notFoundResponse();
    }
    return json({ namespace: to, from: r.from, status: r.status });
  },
};

const aliasRoutes: Route[] = [
  {
    method: "PUT",
    path: /^\/v1\/admin\/aliases$/,
    async handle(ctx) {
      const body = await parseBody(ctx.req, AliasRequestSchema);
      if (!body.ok) return body.res;
      const { aliasId, canonicalId: canon } = body.value;
      const p = ctx.principal;
      const { storage } = ctx.deps;
      const scope = await prepare(ctx);
      // A canonical that is itself an alias would chain: authorize against
      // its target (so a non-admin still gets the plain 404), then refuse.
      const target = await canonicalId(storage, scope, canon);
      const ns = await storage.getAssignment(scope, target);
      if (
        !ns ||
        !can(p, "admin", ns, target) ||
        !can(p, "admin", ns, aliasId)
      ) {
        return notFoundResponse();
      }
      if (target !== canon) return aliasConflict();
      const reservedBy = evaluateRules(
        await storage.getRules(scope),
        aliasId,
        undefined,
      );
      if (reservedBy.some((r) => !can(p, "admin", r, aliasId))) {
        return aliasConflict();
      }
      const r = await storage.addAlias(scope, aliasId, canon);
      if (r === "conflict") return aliasConflict();
      return json(
        { aliasId, canonicalId: canon, status: r },
        r === "created" ? 201 : 200,
      );
    },
  },
  {
    method: "GET",
    path: /^\/v1\/admin\/aliases$/,
    async handle(ctx) {
      const p = ctx.principal;
      const { storage } = ctx.deps;
      const scope = await prepare(ctx);
      const all = await storage.listAliases(scope);
      const nsOf = await storage.getAssignments(scope, [
        ...new Set(all.map((a) => a.canonicalId)),
      ]);
      return json({
        aliases: all.filter((a) => {
          const ns = nsOf.get(a.canonicalId);
          return ns !== undefined && can(p, "admin", ns, a.canonicalId);
        }),
      });
    },
  },
];

const auditRoute: Route = {
  method: "GET",
  path: /^\/v1\/admin\/audit$/,
  async handle(ctx) {
    const p = ctx.principal;
    const { storage } = ctx.deps;
    const scope = await prepare(ctx);
    const raw = Number(
      ctx.url.searchParams.get("limit") ?? AUDIT_DEFAULT_LIMIT,
    );
    const limit = Number.isInteger(raw)
      ? Math.min(Math.max(raw, 1), AUDIT_MAX_LIMIT)
      : AUDIT_DEFAULT_LIMIT;
    let namespaces: "*" | Set<string>;
    if (adminEverywhere(p)) namespaces = "*";
    else {
      namespaces = new Set(
        (await storage.listNamespaces(scope)).filter((ns) =>
          can(p, "admin", ns),
        ),
      );
      if (namespaces.size === 0) return forbidden();
    }
    return json({
      entries: await storage.listAudit(scope, { limit, namespaces }),
    });
  },
};

export const adminNamespaceRoutes: Route[] = [
  ...namespaceRoutes,
  moveRoute,
  ...aliasRoutes,
  auditRoute,
];
