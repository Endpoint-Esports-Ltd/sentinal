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

/** Human-readable report (warnings are NOT included — print them separately). */
export function formatProjectId(r: PortableProjectId): string {
  const rows: Array<[string, string]> = [
    ["Project ID:", r.id],
    ["Source:", r.source],
    ["Display name:", r.displayName ?? "(none)"],
    ["Portable:", portability(r)],
    ["ID file:", ID_FILE_LABELS[r.idFile] ?? r.idFile],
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
    .action((opts: { json?: boolean; cwd: string }) => {
      const result = portableProjectId(opts.cwd);
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatProjectId(result));
      }
      for (const w of result.warnings) console.error(`warning: ${w}`);
    });
}
