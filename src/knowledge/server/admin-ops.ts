/**
 * Operator commands behind `sentinal knowledge-server namespaces|projects|
 * aliases …` (Phase 4 Task 12). They run through the storage API as the app
 * role — RLS applies, exactly like the HTTP admin routes — with the subject
 * `cli:<$USER>`, which every audited mutation records as its actor.
 *
 * Exit codes: 0 done (including idempotent no-ops), 1 refused or not found,
 * 2 invalid input. Validation errors never echo the rejected value.
 */
import { NAMESPACE_RE, PROJECT_ID_RE } from "../protocol/ids.js";
import {
  NamespaceRulesSchema,
  type NamespaceRules,
} from "../protocol/server-admin.js";
import type { ServerStorage } from "./storage/server-types.js";
import type { Scope } from "./storage/types.js";

export type AdminCommand =
  | { kind: "namespaces.create"; name: string }
  | { kind: "namespaces.list" }
  | { kind: "namespaces.delete"; name: string }
  | { kind: "namespaces.set-rules"; name: string; rules: unknown }
  | {
      kind: "projects.assign";
      projectId: string;
      namespace: string;
      displayName?: string;
    }
  | { kind: "projects.move"; projectId: string; namespace: string }
  | { kind: "projects.list"; namespace: string }
  | { kind: "aliases.add"; aliasId: string; canonicalId: string }
  | { kind: "aliases.list" };

export interface AdminCtx {
  storage: ServerStorage;
  scope: Scope;
  json: boolean;
  out: (line: string) => void;
}

export function cliActor(env: Record<string, string | undefined>): string {
  const user = (env.USER ?? env.LOGNAME ?? "").trim();
  return `cli:${/^[A-Za-z0-9._@-]{1,64}$/.test(user) ? user : "unknown"}`;
}

function invalid(ctx: AdminCtx, what: string): 2 {
  ctx.out(
    ctx.json ? JSON.stringify({ error: `invalid ${what}` }) : `invalid ${what}`,
  );
  return 2;
}

/** Print `text` (plain) or `data` (JSON) and return `code`. */
function say(ctx: AdminCtx, code: 0 | 1, text: string, data: object): 0 | 1 {
  ctx.out(ctx.json ? JSON.stringify(data) : text);
  return code;
}

function namesOk(c: AdminCommand): string | null {
  const ns = (v: string | undefined) => v === undefined || NAMESPACE_RE.test(v);
  const pid = (v: string | undefined) =>
    v === undefined || PROJECT_ID_RE.test(v);
  const a = c as Partial<Record<string, string>>;
  if (!ns(a.name) || !ns(a.namespace)) return "namespace name";
  if (!pid(a.projectId) || !pid(a.aliasId) || !pid(a.canonicalId)) {
    return "project id";
  }
  return null;
}

function rulesText(r: NamespaceRules | undefined): string {
  if (!r) return "";
  const parts: string[] = [];
  if (r.projectIds?.length) parts.push(`projects ${r.projectIds.join(",")}`);
  if (r.origins?.length) parts.push(`origins ${r.origins.join(",")}`);
  if (r.autoPromoteThreshold) {
    parts.push(`auto-promote ${r.autoPromoteThreshold}`);
  }
  return parts.length ? `\t${parts.join("\t")}` : "";
}

export async function runAdminCommand(
  ctx: AdminCtx,
  c: AdminCommand,
): Promise<0 | 1 | 2> {
  const bad = namesOk(c);
  if (bad) return invalid(ctx, bad);
  const { storage, scope } = ctx;
  await storage.ensureTenant(scope);
  switch (c.kind) {
    case "namespaces.create": {
      const r = await storage.createNamespace(scope, c.name);
      return say(
        ctx,
        0,
        r === "created"
          ? `created namespace ${c.name}`
          : `namespace ${c.name} already exists`,
        { status: r, namespace: c.name },
      );
    }
    case "namespaces.list": {
      const list = await storage.namespaceInfo(scope);
      if (ctx.json) return say(ctx, 0, "", { namespaces: list });
      for (const n of list) {
        ctx.out(`${n.name}\t${n.projects} projects${rulesText(n.rules)}`);
      }
      return 0;
    }
    case "namespaces.delete": {
      const r = await storage.deleteNamespace(scope, c.name);
      const text = {
        deleted: `deleted namespace ${c.name}`,
        not_found: `namespace ${c.name} not found`,
        not_empty: `namespace ${c.name} still has projects`,
        protected: `namespace ${c.name} is protected`,
      }[r];
      return say(ctx, r === "deleted" ? 0 : 1, text, {
        status: r,
        namespace: c.name,
      });
    }
    case "namespaces.set-rules": {
      const rules = NamespaceRulesSchema.safeParse(c.rules);
      if (!rules.success) return invalid(ctx, "rules");
      const r = await storage.setRules(scope, c.name, rules.data);
      return say(
        ctx,
        r === "ok" ? 0 : 1,
        r === "ok"
          ? `set rules of namespace ${c.name}`
          : `namespace ${c.name} not found`,
        { status: r, namespace: c.name },
      );
    }
    case "projects.assign": {
      const known = await storage.listNamespaces(scope);
      if (!known.includes(c.namespace)) {
        return say(ctx, 1, `namespace ${c.namespace} not found`, {
          status: "no_namespace",
        });
      }
      const r = await storage.assign(
        scope,
        c.projectId,
        c.namespace,
        c.displayName,
      );
      const same = r.namespace === c.namespace;
      return say(
        ctx,
        r.status === "assigned" || same ? 0 : 1,
        r.status === "assigned"
          ? `assigned ${c.projectId} to ${c.namespace}`
          : `${c.projectId} is already assigned to ${r.namespace}${same ? "" : " (use projects move)"}`,
        { status: r.status, projectId: c.projectId, namespace: r.namespace },
      );
    }
    case "projects.move": {
      const r = await storage.moveProject(scope, c.projectId, c.namespace);
      if (!("from" in r)) {
        const text =
          r.status === "not_found"
            ? `${c.projectId} is not assigned`
            : `namespace ${c.namespace} not found`;
        return say(ctx, 1, text, { status: r.status });
      }
      return say(
        ctx,
        0,
        r.status === "moved"
          ? `moved ${c.projectId} from ${r.from} to ${c.namespace}`
          : `${c.projectId} is already in ${c.namespace}`,
        { status: r.status, from: r.from, namespace: c.namespace },
      );
    }
    case "projects.list": {
      const list = await storage.listAssignments(scope, c.namespace);
      if (ctx.json) return say(ctx, 0, "", { projects: list });
      for (const p of list) {
        ctx.out(
          `${p.projectId}\t${p.namespace}\t${p.displayName ?? "-"}\t${p.assignedBy}`,
        );
      }
      return 0;
    }
    case "aliases.add": {
      const r = await storage.addAlias(scope, c.aliasId, c.canonicalId);
      return say(
        ctx,
        r === "conflict" ? 1 : 0,
        r === "conflict"
          ? `alias ${c.aliasId} → ${c.canonicalId} conflicts with an existing project or alias`
          : `alias ${c.aliasId} → ${c.canonicalId} ${r}`,
        { status: r, aliasId: c.aliasId, canonicalId: c.canonicalId },
      );
    }
    case "aliases.list": {
      const list = await storage.listAliases(scope);
      if (ctx.json) return say(ctx, 0, "", { aliases: list });
      for (const a of list) {
        ctx.out(`${a.aliasId}\t→ ${a.canonicalId}\t${a.createdBy}`);
      }
      return 0;
    }
  }
}
