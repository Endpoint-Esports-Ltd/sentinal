/**
 * The client's side of the drain-time re-check (Phase 6, security
 * carry-over): builds each queued row's `Binding` from the request that
 * queued it, and answers the drainer's `check` from the CURRENT route
 * (url + principal scope) and the project's CURRENT resolution. Rows that
 * fail move to the dead letters; each pass raises one warning per project
 * naming counts, reasons and ids — never memory content.
 */
import type { Notice } from "./resolve.js";
import type { Resolver } from "./resolve.js";
import type { DrainDeps } from "./drain.js";
import {
  checkBinding,
  type Binding,
  type DeadLetterStore,
  type ProjectNow,
} from "./dead-letter.js";
import type { OutboxRow } from "./outbox.js";

export interface GuardDeps {
  server(name: string): { server: { url: string }; scope: string } | null;
  resolver: Resolver;
  deadLetters: DeadLetterStore;
  projectKeysOf(projectId: string): string[];
  notify(n: Notice): void;
}

export interface Guard {
  /** Binding for a row queued now for `projectKey` on `route`. */
  bind(
    route: string,
    projectId: string,
    projectKey?: string | null,
    namespace?: string | null,
  ): Binding | null;
  drainDeps: Pick<DrainDeps, "check" | "deadLetter" | "onDeadLettered">;
}

export function createGuard(d: GuardDeps): Guard {
  const keyOf = (row: OutboxRow): string | null =>
    row.binding?.projectKey ?? d.projectKeysOf(row.projectId)[0] ?? null;

  async function projectNow(row: OutboxRow): Promise<ProjectNow> {
    const key = keyOf(row);
    if (!key || d.resolver.isUnassigned(key)) return { kind: "wait" };
    const r = await d.resolver.resolveProject(key);
    if (!r) return { kind: "gone" };
    if (r.kind === "unresolved") return { kind: "wait" };
    return {
      kind: "routed",
      route: r.server.name,
      projectId: r.projectId,
      namespace: r.namespace,
    };
  }

  return {
    bind(route, projectId, projectKey, namespace) {
      const srv = d.server(route);
      if (!srv) return null;
      const key = projectKey ?? d.projectKeysOf(projectId)[0] ?? null;
      let ns = namespace ?? null;
      if (namespace === undefined && key) {
        const r = d.resolver.peek(key);
        if (r?.kind === "routed" && r.projectId === projectId) {
          ns = r.namespace;
        }
      }
      return {
        url: srv.server.url,
        scope: srv.scope,
        projectKey: key,
        projectId,
        namespace: ns,
      };
    },
    drainDeps: {
      async check(row) {
        const srv = d.server(row.route);
        if (!row.binding)
          return checkBinding(row, null, null, { kind: "wait" });
        if (!srv) return checkBinding(row, row.binding, null, { kind: "wait" });
        const current = { url: srv.server.url, scope: srv.scope };
        const quick = checkBinding(row, row.binding, current, {
          kind: "routed",
          route: row.route,
          projectId: row.projectId,
          namespace: null,
        });
        if (!("ok" in quick)) return quick;
        return checkBinding(row, row.binding, current, await projectNow(row));
      },
      deadLetter(row, reason) {
        d.deadLetters.move(row, reason);
      },
      onDeadLettered(rows) {
        for (const n of deadLetterNotices(rows, d.projectKeysOf)) d.notify(n);
      },
    },
  };
}

/** One warning per project: counts, reasons, ids — never content. */
export function deadLetterNotices(
  rows: Array<{ row: OutboxRow; reason: string }>,
  projectKeysOf: (projectId: string) => string[],
): Notice[] {
  const by = new Map<
    string,
    { route: string; projectId: string; reasons: Set<string>; ids: string[] }
  >();
  for (const { row, reason } of rows) {
    const key =
      row.binding?.projectKey ?? projectKeysOf(row.projectId)[0] ?? null;
    if (!key) continue;
    const g = by.get(key) ?? {
      route: row.route,
      projectId: row.projectId,
      reasons: new Set<string>(),
      ids: [],
    };
    g.reasons.add(reason);
    g.ids.push(row.uid ?? `remote ${row.targetRemoteId ?? "?"}`);
    by.set(key, g);
  }
  return [...by].map(([projectPath, g]) => ({
    source: "knowledge-dead-letter",
    projectPath,
    title: "Knowledge server: queued writes held back",
    message:
      `${g.ids.length} queued write${g.ids.length === 1 ? "" : "s"} for ${g.projectId} on ${g.route} ` +
      `no longer match the server, login or project they were queued for (${[...g.reasons].join(", ")}) ` +
      `and were moved to dead letters (ids: ${g.ids.slice(0, 10).join(", ")}${g.ids.length > 10 ? ", …" : ""}). ` +
      "Review with `sentinal knowledge dead-letters`.",
  }));
}
