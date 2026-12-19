/**
 * `GET /v1/namespaces?access=read|write|admin&project=` — the existing
 * namespaces of the caller's tenant it holds `access` on (with `project`,
 * for that project: a project-restricted token's list applies). Needs only
 * authentication: a caller with no access gets `[]`. Filtered by
 * `namespacesWith`, the same filter as the D9 409, so it never names a
 * namespace the caller cannot read, and every listed `write` namespace is
 * one the assignment endpoint accepts.
 */
import { namespacesWith } from "../../auth/index.js";
import { NamespacesQuerySchema } from "../../protocol/index.js";
import type { Route } from "../app.js";
import { json, parseValue, queryObject } from "../http.js";
import { ensureTenantOnce, scopeOf } from "../project-access.js";

export const namespaceListRoutes: Route[] = [
  {
    method: "GET",
    path: /^\/v1\/namespaces$/,
    async handle(ctx) {
      const q = parseValue(queryObject(ctx.url), NamespacesQuerySchema);
      if (!q.ok) return q.res;
      const scope = scopeOf(ctx.principal);
      await ensureTenantOnce(ctx.deps.storage, scope);
      const all = await ctx.deps.storage.listNamespaces(scope);
      const namespaces = namespacesWith(
        ctx.principal,
        q.value.access,
        all,
        q.value.project,
      ).sort();
      return json({ namespaces });
    },
  },
];
