/**
 * `sentinal knowledge …` — the knowledge-server CLIENT commands (Phase 6,
 * Task 10). Each subcommand is a `runX(ctx, opts) → {lines, exitCode}` in
 * `./knowledge/`; this file only wires commander and prints. Commands that
 * need the store open it through `openKnowledge` (logins refreshed first;
 * refresh warnings go to stderr).
 */
import type { Command } from "commander";
import { homedir } from "node:os";
import {
  openKnowledge,
  defaultReadFile,
  type KnowledgeCtx,
} from "./knowledge/context.js";
import { runServers } from "./knowledge/servers.js";
import { runStatus } from "./knowledge/status.js";
import { runFlush } from "./knowledge/flush.js";
import { runPromote } from "./knowledge/promote.js";
import { runDeadLetters } from "./knowledge/dead-letters.js";
import { runAssign } from "./knowledge/assign.js";
import {
  runNamespaces,
  type NamespacesOptions,
} from "./knowledge/namespaces.js";
import { createAsk } from "./knowledge/prompt.js";
import { runPush, type PushOptions } from "./knowledge/push.js";
import { runLogin, runLogout, type CommandResult } from "./knowledge/login.js";

function emit(r: CommandResult): void {
  for (const l of r.lines) {
    if (r.exitCode === 0) console.log(l);
    else console.error(l);
  }
  if (r.exitCode !== 0) process.exitCode = r.exitCode;
}

/** Run a command that opens its own context; a throw is exit 2. */
async function emitAsync(p: Promise<CommandResult>): Promise<void> {
  try {
    emit(await p);
  } catch (e) {
    emit({
      lines: [`knowledge: ${e instanceof Error ? e.message : String(e)}`],
      exitCode: 2,
    });
  }
}

async function withCtx(
  fn: (ctx: KnowledgeCtx) => Promise<CommandResult>,
): Promise<void> {
  let ctx: KnowledgeCtx | null = null;
  try {
    ctx = await openKnowledge({ env: process.env, cwd: process.cwd() });
    for (const w of ctx.warnings) console.error(`warning: ${w}`);
    emit(await fn(ctx));
  } catch (e) {
    emit({
      lines: [`knowledge: ${e instanceof Error ? e.message : String(e)}`],
      exitCode: 2,
    });
  } finally {
    await ctx?.close();
  }
}

const loginDeps = () => ({
  env: process.env,
  readFile: defaultReadFile,
  homedir,
  print: (l: string) => console.error(l),
});

export function registerKnowledgeCommand(program: Command): void {
  const k = program
    .command("knowledge")
    .description("Knowledge-server client: routing, sync, login, dead letters");

  k.command("servers")
    .description("List configured servers and how this project resolves")
    .action(() => withCtx((ctx) => runServers(ctx)));

  k.command("assign")
    .description(
      "Assign this project to a server namespace (prompts when needed)",
    )
    .option("--server <name>", "knowledge server")
    .option("--namespace <ns>", "namespace to assign")
    .action((o: { server?: string; namespace?: string }) =>
      withCtx((ctx) => runAssign(ctx, o, createAsk())),
    );

  k.command("namespaces")
    .description(
      "List the namespaces you can write to (or --access read|admin) per server",
    )
    .option("--access <level>", "read, write or admin (default write)")
    .option("--server <name>", "only this server")
    .option("--project <id>", "project id (default: this project's)")
    .option("--json", "print JSON")
    .action((o: NamespacesOptions) => withCtx((ctx) => runNamespaces(ctx, o)));

  k.command("status")
    .description("Reachability, auth, outbox and dead letters per server")
    .action(() => withCtx((ctx) => runStatus(ctx)));

  k.command("flush")
    .description("Send queued writes and specs now (exit 1 while any remain)")
    .option("--timeout <duration>", "budget, e.g. 30s (default 30s)")
    .action((o: { timeout?: string }) => withCtx((ctx) => runFlush(ctx, o)));

  k.command("promote <id>")
    .description("Promote a private server observation to team (author only)")
    .option("--shared", "also mark it shared (curated)")
    .action((id: string, o: { shared?: boolean }) =>
      withCtx((ctx) => runPromote(ctx, id, o)),
    );

  k.command("dead-letters")
    .description("List, requeue or drop writes held back by the binding check")
    .option("--requeue <id|all>", "re-bind to the current route and requeue")
    .option("--drop <id|all>", "delete dead letters")
    .option("--yes", "confirm requeueing a patch or delete")
    .action((o: { requeue?: string; drop?: string; yes?: boolean }) =>
      withCtx((ctx) => runDeadLetters(ctx, o)),
    );

  k.command("push")
    .description(
      "Import local never-remote observations and specs into the server",
    )
    .option(
      "--map <key=id|origin>",
      "portable id or git remote for a project key (repeatable)",
      (v: string, prev: string[] = []) => [...prev, v],
    )
    .option("--server <name>", "knowledge server to assign to")
    .option("--namespace <ns>", "namespace to assign to")
    .option("--non-interactive", "skip unresolved projects instead of asking")
    .option("--dry-run", "count only; write and assign nothing")
    .option("--timeout <duration>", "send budget, e.g. 2m (default 30s)")
    .action((o: PushOptions) =>
      emitAsync(
        runPush({ env: process.env, cwd: process.cwd() }, o, createAsk()),
      ),
    );

  k.command("login")
    .description("Log in to a login server (OAuth device flow)")
    .option("--route <name>", "server (default: the only login server)")
    .option("--issuer <url>", "must equal the configured oidc.issuer")
    .option("--client-id <id>", "override the configured oidc.clientId")
    .action(async (o: { route?: string; issuer?: string; clientId?: string }) =>
      emit(await runLogin(o, loginDeps())),
    );

  k.command("logout")
    .description("Remove a login token (revoked when the issuer supports it)")
    .option("--route <name>", "server (default: the only login server)")
    .action(async (o: { route?: string }) =>
      emit(await runLogout(o, loginDeps())),
    );
}
