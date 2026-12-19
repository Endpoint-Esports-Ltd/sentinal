/**
 * `sentinal knowledge-server …` — the distributed knowledge server
 * (docs/plans/2026-12-18-distributed-knowledge-server.md). The subcommands
 * come from `KNOWLEDGE_SERVER_SUBCOMMANDS`.
 */
import type { Command } from "commander";
import { KNOWLEDGE_SERVER_SUBCOMMANDS } from "./knowledge-server-subcommands.js";

export function registerKnowledgeServerCommand(
  program: Command,
  version = "0.0.0",
): void {
  const root = program
    .command("knowledge-server")
    .description("Run and administer the shared knowledge server");
  for (const sub of KNOWLEDGE_SERVER_SUBCOMMANDS) {
    const cmd = root.command(sub.name).description(sub.description);
    sub.configure(cmd);
    cmd.action((opts: Record<string, unknown>) =>
      sub.action(opts, { version }),
    );
  }
}
