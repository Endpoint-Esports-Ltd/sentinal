/**
 * `sentinal knowledge assign [--server <name>] [--namespace <ns>]` (Phase 6,
 * D9/D10): with `--namespace`, assign the current project directly; without,
 * discover it — one server already knows it → associate; otherwise prompt
 * for the server, then a namespace (Deviation 9: the offered list is what the
 * client can know; any other name may be typed, the server decides).
 */
import {
  assignProject,
  writableNamespaces,
} from "../../../knowledge/client/assign.js";
import type { KnowledgeCtx } from "./context.js";
import type { CommandResult } from "./login.js";
import type { Ask } from "./prompt.js";

const fail = (line: string, exitCode = 1): CommandResult => ({
  lines: [line],
  exitCode,
});

export async function runAssign(
  ctx: KnowledgeCtx,
  opts: { server?: string; namespace?: string },
  ask: Ask,
): Promise<CommandResult> {
  const op = ctx.op;
  if (!op) return fail("No knowledge server configured (memory is local).");
  if (opts.server && !op.server(opts.server)) {
    return fail(`unknown server: ${opts.server}`, 2);
  }
  let r;
  try {
    r = await op.resolve(ctx.projectKey);
  } catch {
    r = null;
  }
  if (!r) return fail(`${ctx.projectKey}: no project id could be derived`);
  const key = ctx.projectKey;

  if (!opts.namespace) {
    if (
      // Routed to an auto-assign server (namespace still null): not assigned yet.
      r.kind === "routed" &&
      r.namespace !== null &&
      (!opts.server || opts.server === r.server.name)
    ) {
      return {
        lines: [
          `${key} is routed to ${r.server.name}/${r.namespace ?? "(auto-assign)"} via ${r.via}.`,
        ],
        exitCode: 0,
      };
    }
    const hits = r.kind === "unresolved" ? r.hits : {};
    const known = Object.entries(hits).filter(
      ([s]) => !opts.server || s === opts.server,
    );
    if (known.length === 1) {
      const [server, namespace] = known[0]!;
      op.associations.set(r.projectId, { server, namespace });
      op.forget(key);
      return {
        lines: [
          `${key} associated with ${server}/${namespace} (already assigned there).`,
        ],
        exitCode: 0,
      };
    }
  }

  let server = opts.server;
  if (!server) {
    const names = ctx.config.servers.map((s) => s.name);
    server =
      names.length === 1
        ? names[0]
        : ((await ask("Knowledge server", names)) ?? undefined);
    if (!server) return fail("assign cancelled");
    if (!op.server(server)) return fail(`unknown server: ${server}`, 2);
  }
  const h = op.server(server)!;
  let namespace = opts.namespace;
  if (!namespace) {
    const offered = await writableNamespaces(h.server, h.http, {
      unassigned: op.writableFor(key),
      association: op.associations.get(r.projectId)?.namespace ?? null,
    });
    namespace =
      (await ask(`Namespace on ${server} (number or name)`, offered)) ??
      undefined;
    if (!namespace) return fail("assign cancelled");
  }
  const res = await assignProject({
    server: h.server,
    http: h.http,
    associations: op.associations,
    projectId: r.projectId,
    displayName: r.displayName,
    namespace,
  });
  op.forget(key);
  if (!res.ok) return fail(`assign failed: ${res.message}`);
  return {
    lines: [
      `${key} ${res.status === "assigned" ? "assigned" : "already assigned"} to ${server}/${res.namespace} (project id ${r.projectId}).`,
    ],
    exitCode: 0,
  };
}
