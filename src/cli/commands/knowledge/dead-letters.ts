/**
 * `sentinal knowledge dead-letters [--requeue <id|all>] [--drop <id|all>]
 * [--yes]` (Phase 6, D4): queued writes the drain-time re-check held back.
 * Never auto-deleted or auto-requeued. A requeue re-binds the row to the
 * project's CURRENT route (the drain re-checks it again); a patch or delete
 * goes back only onto its own route and project and needs `--yes` after its
 * url, project and remote id are shown. Ids and counts only — no content.
 */
import type { DeadLetter } from "../../../knowledge/client/dead-letter.js";
import type { KnowledgeCtx } from "./context.js";
import type { CommandResult } from "./login.js";

const when = (ms: number) => new Date(ms).toISOString();

function describe(d: DeadLetter): string {
  return `#${d.id} ${d.kind} route ${d.route} project ${d.projectKey ?? "?"} (${d.projectId}) — ${d.reason}, queued ${when(d.queuedAt)}`;
}

async function requeueOne(
  ctx: KnowledgeCtx,
  d: DeadLetter,
  yes: boolean,
): Promise<{ line: string; ok: boolean }> {
  if (d.kind !== "create" && !yes) {
    return {
      ok: false,
      line: `#${d.id}: a ${d.kind} of remote id ${d.targetRemoteId ?? "?"} on ${d.url ?? d.route} for project ${d.projectKey ?? d.projectId} — re-run with --yes to requeue it`,
    };
  }
  if (!d.projectKey) {
    return { ok: false, line: `#${d.id}: no project key recorded; drop it` };
  }
  const r = await ctx.client.routeFor(d.projectKey);
  if (!r) {
    return {
      ok: false,
      line: `#${d.id}: ${d.projectKey} is not routed to a knowledge server now`,
    };
  }
  const out = ctx.client.deadLetters()!.requeue(d.id, {
    route: r.route,
    projectId: r.projectId,
    binding: {
      url: r.server.url,
      scope: r.scope,
      projectKey: d.projectKey,
      projectId: r.projectId,
      namespace: r.namespace,
    },
  });
  if (out === "requeued") {
    return { ok: true, line: `#${d.id}: requeued to ${r.route}` };
  }
  return {
    ok: false,
    line:
      out === "refused"
        ? `#${d.id}: refused — the project now resolves to another route or project id`
        : `#${d.id}: no such dead letter`,
  };
}

export async function runDeadLetters(
  ctx: KnowledgeCtx,
  opts: { requeue?: string; drop?: string; yes?: boolean },
): Promise<CommandResult> {
  const store = ctx.client.deadLetters();
  if (!store) {
    return { lines: ["No knowledge server configured."], exitCode: 0 };
  }
  if (opts.drop) {
    if (opts.drop !== "all" && !/^\d+$/.test(opts.drop)) {
      return { lines: [`invalid id: ${opts.drop}`], exitCode: 2 };
    }
    const n = store.drop(opts.drop === "all" ? "all" : Number(opts.drop));
    return { lines: [`dropped ${n} dead letter(s)`], exitCode: n > 0 ? 0 : 1 };
  }
  if (opts.requeue) {
    const targets =
      opts.requeue === "all"
        ? store.list()
        : /^\d+$/.test(opts.requeue)
          ? [store.get(Number(opts.requeue))].filter(
              (x): x is DeadLetter => x !== null,
            )
          : null;
    if (targets === null) {
      return { lines: [`invalid id: ${opts.requeue}`], exitCode: 2 };
    }
    if (targets.length === 0) {
      return { lines: ["no such dead letter"], exitCode: 1 };
    }
    const lines: string[] = [];
    let ok = true;
    for (const d of targets) {
      const r = await requeueOne(ctx, d, opts.yes === true);
      lines.push(r.line);
      ok &&= r.ok;
    }
    return { lines, exitCode: ok ? 0 : 1 };
  }
  const all = store.list();
  if (all.length === 0) return { lines: ["No dead letters."], exitCode: 0 };
  return {
    lines: [`${all.length} dead letter(s):`, ...all.map(describe)],
    exitCode: 0,
  };
}
