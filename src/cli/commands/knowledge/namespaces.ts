/**
 * `sentinal knowledge namespaces [--access read|write|admin] [--server <name>]
 * [--project <id>] [--json]`: the existing namespaces the caller holds
 * `access` on (default `write` — where this project could be assigned), per
 * configured server, from `GET /v1/namespaces`. `--project` defaults to the
 * current project's id, so a project-restricted token's list applies; the
 * endpoint's own default access is `read`. Exit 1 when any server cannot
 * answer (unreachable, or the token is refused); 2 for a bad option.
 */
import { asHttpError } from "../../../knowledge/client/backend.js";
import {
  NAMESPACE_ACCESS,
  PROJECT_ID_RE,
  type NamespaceAccess,
} from "../../../knowledge/protocol/index.js";
import type { KnowledgeCtx } from "./context.js";
import type { CommandResult } from "./login.js";

export interface NamespacesOptions {
  access?: string;
  server?: string;
  project?: string;
  json?: boolean;
}

const fail = (line: string, exitCode = 1): CommandResult => ({
  lines: [line],
  exitCode,
});

type Answer =
  { server: string; namespaces: string[] } | { server: string; error: string };

function errorText(e: unknown): string {
  const err = asHttpError(e);
  if (err.code === "UNAUTHORIZED") {
    return "not authenticated (sentinal knowledge login)";
  }
  return err.message;
}

async function currentProject(ctx: KnowledgeCtx): Promise<string | undefined> {
  try {
    return (await ctx.op!.resolve(ctx.projectKey))?.projectId;
  } catch {
    return undefined;
  }
}

export async function runNamespaces(
  ctx: KnowledgeCtx,
  opts: NamespacesOptions,
): Promise<CommandResult> {
  const op = ctx.op;
  if (!op) return fail("No knowledge server configured (memory is local).");
  const access = (opts.access ?? "write") as NamespaceAccess;
  if (!NAMESPACE_ACCESS.includes(access)) {
    return fail(`--access must be one of ${NAMESPACE_ACCESS.join(", ")}`, 2);
  }
  if (opts.project !== undefined && !PROJECT_ID_RE.test(opts.project)) {
    return fail(`--project is not a project id: ${opts.project}`, 2);
  }
  if (opts.server && !op.server(opts.server)) {
    return fail(`unknown server: ${opts.server}`, 2);
  }
  const project = opts.project ?? (await currentProject(ctx));
  const names = opts.server
    ? [opts.server]
    : ctx.config.servers.map((s) => s.name);
  const answers: Answer[] = [];
  for (const name of names) {
    const h = op.server(name)!;
    try {
      const namespaces = await h.http.namespaces(
        { access, project },
        { retries: 0, force: true },
      );
      answers.push({ server: name, namespaces });
    } catch (e) {
      answers.push({ server: name, error: errorText(e) });
    }
  }
  const exitCode = answers.some((a) => "error" in a) ? 1 : 0;
  if (opts.json) {
    return {
      lines: [
        JSON.stringify({ access, project: project ?? null, servers: answers }),
      ],
      exitCode,
    };
  }
  const lines = answers.map((a) =>
    "error" in a
      ? `${a.server}: error: ${a.error}`
      : `${a.server}: ${a.namespaces.join(", ") || "none"}`,
  );
  return { lines, exitCode };
}
