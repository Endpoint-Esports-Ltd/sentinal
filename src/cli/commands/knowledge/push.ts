/**
 * `sentinal knowledge push [--map <key=pid|origin>…] [--server] [--namespace]
 * [--non-interactive] [--dry-run] [--timeout]` (Phase 6, Task 11 — D8 +
 * backfill): import every local project's never-remote observations (and
 * its specs) into the knowledge server, idempotently (uids).
 *
 * Each project with such rows is mapped to a portable id (`--map`, else its
 * checkout); a project without one (missing checkout, no remote) is
 * UNMAPPABLE and reported. It then resolves like any project; `--server` /
 * `--namespace` assign it first; an unresolved project is prompted for
 * (`knowledge assign`), or skipped with `--non-interactive`. `--dry-run`
 * writes nothing and assigns nothing. Exit 1 while anything is unsent,
 * unmappable or unresolved.
 */
import { normalizeRemoteUrl } from "../../../project/portable-id-normalize.js";
import {
  isValidProjectId,
  portableIdForProjectKey,
  portableIdFromOrigin,
  type PortableProjectId,
} from "../../../project/portable-id.js";
import type { BackfillCounts } from "../../../knowledge/client/push.js";
import type { RouteCtx } from "../../../knowledge/client/backend.js";
import { runAssign } from "./assign.js";
import { openKnowledge, type CliDeps, type KnowledgeCtx } from "./context.js";
import { parseDuration } from "./flush.js";
import type { CommandResult } from "./login.js";
import type { Ask } from "./prompt.js";

export interface PushOptions {
  map?: string[];
  server?: string;
  namespace?: string;
  nonInteractive?: boolean;
  dryRun?: boolean;
  timeout?: string;
}

const NETWORK_ORIGIN = /^[^\s/]+\.[^\s/]+\/\S+$/;

/** `key=<pid1_…|origin>` → project key → portable id. Throws on bad input. */
export function parseMaps(entries: string[] = []): Map<string, string> {
  const out = new Map<string, string>();
  for (const e of entries) {
    const i = e.indexOf("=");
    if (i <= 0)
      throw new Error(`--map ${e}: expected <project key>=<id|origin>`);
    const key = e.slice(0, i).trim();
    const value = e.slice(i + 1).trim();
    if (isValidProjectId(value) && !value.startsWith("pidl_")) {
      out.set(key, value);
      continue;
    }
    const origin = normalizeRemoteUrl(value);
    // A network remote only (`host.tld/path`), never a local path.
    if (!origin || !NETWORK_ORIGIN.test(origin))
      throw new Error(`--map ${e}: not a project id or git remote`);
    out.set(key, portableIdFromOrigin(origin));
  }
  return out;
}

function mappedId(id: string): PortableProjectId {
  return {
    id,
    source: "env",
    displayName: null,
    portable: true,
    forkAmbiguous: false,
    idFile: "absent",
    warnings: [],
  } as PortableProjectId;
}

function pushKeys(ctx: KnowledgeCtx): string[] {
  return (
    ctx.store
      .getRawDb()
      .prepare(
        "SELECT DISTINCT project_path FROM observations WHERE remote_id IS NULL ORDER BY project_path",
      )
      .all() as Array<{ project_path: string }>
  ).map((r) => r.project_path);
}

type Outcome =
  | { key: string; kind: "unmappable" | "unresolved"; why: string }
  | { key: string; kind: "pushed"; route: RouteCtx; counts: BackfillCounts };

async function routeOne(
  ctx: KnowledgeCtx,
  key: string,
  opts: PushOptions,
  ask: Ask,
): Promise<RouteCtx | string> {
  const op = ctx.op!;
  const keyed = { ...ctx, projectKey: key };
  if (opts.namespace && !opts.dryRun) {
    const a = await runAssign(keyed, opts, ask);
    if (a.exitCode !== 0) return a.lines.join("; ");
  }
  const r = await op.resolve(key).catch(() => null);
  if (r?.kind === "unresolved") {
    if (opts.nonInteractive || opts.dryRun) {
      return "no server or namespace decides it (run sentinal knowledge assign there, or pass --server/--namespace)";
    }
    const a = await runAssign(keyed, { server: opts.server }, ask);
    if (a.exitCode !== 0) return a.lines.join("; ");
  }
  return (await ctx.client.routeFor(key)) ?? "not routed to a knowledge server";
}

export async function runPush(
  deps: CliDeps,
  opts: PushOptions,
  ask: Ask,
): Promise<CommandResult> {
  let maps: Map<string, string>;
  try {
    maps = parseMaps(opts.map);
  } catch (e) {
    return { lines: [(e as Error).message], exitCode: 2 };
  }
  const fallback =
    deps.portableId ?? ((key: string) => portableIdForProjectKey(key));
  const portableId = (key: string, env: CliDeps["env"]) => {
    const m = maps.get(key);
    return m ? mappedId(m) : fallback(key, env);
  };
  const ctx = await openKnowledge({ ...deps, portableId });
  try {
    if (!ctx.op) {
      return { lines: ["No knowledge server configured."], exitCode: 1 };
    }
    const outcomes: Outcome[] = [];
    for (const key of pushKeys(ctx)) {
      if (!portableId(key, deps.env).portable) {
        outcomes.push({
          key,
          kind: "unmappable",
          why: "no portable project id (missing checkout or no remote) — pass --map",
        });
        continue;
      }
      const route = await routeOne(ctx, key, opts, ask);
      if (typeof route === "string") {
        outcomes.push({ key, kind: "unresolved", why: route });
        continue;
      }
      const counts = ctx.op.backfill(key, route, { dryRun: opts.dryRun });
      if (!opts.dryRun) await ctx.op.specs(key).catch(() => undefined);
      outcomes.push({ key, kind: "pushed", route, counts });
    }
    if (!opts.dryRun && outcomes.some((o) => o.kind === "pushed")) {
      await ctx.client.flushAll(parseDuration(opts.timeout, 30_000));
    }
    return summarize(ctx, outcomes, opts.dryRun === true);
  } finally {
    await ctx.close();
  }
}

function summarize(
  ctx: KnowledgeCtx,
  outcomes: Outcome[],
  dryRun: boolean,
): CommandResult {
  if (outcomes.length === 0) {
    return { lines: ["Nothing to push."], exitCode: 0 };
  }
  const lines: string[] = [];
  let bad = 0;
  let totalSent = 0;
  let totalUnsent = 0;
  for (const o of outcomes) {
    if (o.kind !== "pushed") {
      bad++;
      lines.push(`${o.key}: ${o.kind} — ${o.why}`);
      continue;
    }
    const { route: r, counts: c } = o;
    const unsent = dryRun
      ? 0
      : ctx.op!.outbox.pendingCreates(r.route, r.projectId).length;
    const sent = dryRun ? 0 : Math.max(0, c.queued - unsent);
    totalSent += sent;
    totalUnsent += unsent;
    lines.push(
      `${o.key} → ${r.route}/${r.namespace ?? "(auto-assign)"} (${r.projectId}): ` +
        (dryRun
          ? `would queue ${c.queued}`
          : `queued ${c.queued}, sent ${sent}, unsent ${unsent}`) +
        `, already remote ${c.alreadyRemote}, already queued ${c.alreadyQueued}, dead-lettered ${c.deadLettered}`,
    );
  }
  lines.push(
    dryRun
      ? `(dry run) ${outcomes.length} project(s), ${bad} skipped — nothing was written`
      : `total: sent ${totalSent}, unsent ${totalUnsent}, skipped projects ${bad}`,
  );
  return { lines, exitCode: bad > 0 || totalUnsent > 0 ? 1 : 0 };
}
