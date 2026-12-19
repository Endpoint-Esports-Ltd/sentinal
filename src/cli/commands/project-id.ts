/**
 * `sentinal project id [--json] [--cwd <path>]`
 *
 * Prints the portable project id (D6 of
 * docs/plans/2026-12-18-distributed-knowledge-server.md) of the repository
 * containing `--cwd` (default: the current directory): the id, where it came
 * from, the normalized origin it was derived from, whether it may leave the
 * machine, and what happened to a committed `.sentinal/project-id`.
 * Warnings go to stderr. Resolution never fails, so the exit code is 0.
 *
 * Phase 6 adds the resolved knowledge server and namespace.
 */

import type { Command } from "commander";
import { describeResolution } from "./knowledge/servers.js";
import { openKnowledge, type CliDeps } from "./knowledge/context.js";
import {
  portableProjectId,
  type IdFileStatus,
  type PortableProjectId,
} from "../../project/portable-id.js";

const ID_FILE_LABELS: Record<IdFileStatus, string> = {
  absent: "absent",
  "matches-remote": "present, matches the remote",
  "trusted-opt-in": "present, trusted (opt-in)",
  "ignored-untrusted": "present, ignored (untrusted)",
  invalid: "present, invalid",
};

function portability(r: PortableProjectId): string {
  if (!r.portable) return "no (local only)";
  return r.forkAmbiguous ? "yes (shared by forks)" : "yes";
}

export type KnowledgeJson =
  | { kind: "local" }
  | {
      kind: "routed";
      server: string;
      namespace: string | null;
      via: string;
      projectId: string;
    }
  | { kind: "unresolved"; candidates: string[]; hits: Record<string, string> };

/**
 * How the project resolves to a knowledge server (Phase 6). The client runs
 * on an in-memory store — `project id` never opens the memory DB.
 */
export async function knowledgeResolution(
  cli: CliDeps,
): Promise<{ text: string; json: KnowledgeJson }> {
  const ctx = await openKnowledge({ ...cli, dbPath: ":memory:" });
  try {
    const text = await describeResolution(ctx);
    const r = ctx.op
      ? await ctx.op.resolve(ctx.projectKey).catch(() => null)
      : null;
    const json: KnowledgeJson = !r
      ? { kind: "local" }
      : r.kind === "routed"
        ? {
            kind: "routed",
            server: r.server.name,
            namespace: r.namespace,
            via: r.via,
            projectId: r.projectId,
          }
        : { kind: "unresolved", candidates: r.candidates, hits: r.hits };
    return { text, json };
  } finally {
    await ctx.close();
  }
}

/** Human-readable report (warnings are NOT included — print them separately). */
export function formatProjectId(
  r: PortableProjectId,
  knowledge?: string,
): string {
  const rows: Array<[string, string]> = [
    ["Project ID:", r.id],
    ["Source:", r.source],
    ["Display name:", r.displayName ?? "(none)"],
    ["Portable:", portability(r)],
    ["ID file:", ID_FILE_LABELS[r.idFile] ?? r.idFile],
    ...(knowledge !== undefined
      ? ([["Knowledge:", knowledge]] as Array<[string, string]>)
      : []),
  ];
  return rows.map(([k, v]) => `${k.padEnd(15)}${v}`).join("\n");
}

export function registerProjectCommand(program: Command): void {
  const project = program
    .command("project")
    .description("Project identity commands");

  project
    .command("id")
    .description(
      "Print the portable project id (source, display name, trust status)",
    )
    .option("--json", "Output as JSON")
    .option("--cwd <path>", "Directory inside the repository", process.cwd())
    .option("--no-resolve", "Skip the knowledge-server resolution (offline)")
    .action(async (opts: { json?: boolean; cwd: string; resolve: boolean }) => {
      const result = portableProjectId(opts.cwd);
      const k = opts.resolve
        ? await knowledgeResolution({ env: process.env, cwd: opts.cwd }).catch(
            () => null,
          )
        : null;
      if (opts.json) {
        console.log(
          JSON.stringify(
            k ? { ...result, knowledge: k.json } : result,
            null,
            2,
          ),
        );
      } else {
        console.log(formatProjectId(result, k?.text));
      }
      for (const w of result.warnings) console.error(`warning: ${w}`);
    });
}
