/**
 * `sentinal knowledge-server tokens create|list|revoke` (Phase 4 Task 12).
 * The tokens file is the only token store: `create` writes the sha256 only
 * (atomic, 0600 — the server hot-reloads it) and prints the token ONCE on
 * stdout, with the reminder on stderr so `token=$(…)` captures just the
 * token. `--file` defaults to `SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE`.
 * Exit codes: 0 ok, 1 nothing to revoke, 2 invalid input or file.
 */
import type { Command } from "commander";
import type { KnowledgeServerSubcommand } from "./knowledge-server-subcommands.js";

const FILE_ENV = "SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE";
const collect = (v: string, prev: string[] = []) => [...prev, v];

export interface TokensIo {
  env: Record<string, string | undefined>;
  out: (line: string) => void;
  err: (line: string) => void;
  exit: (code: number) => void;
}

const processIo: TokensIo = {
  env: process.env,
  out: (l) => console.log(l),
  err: (l) => console.error(l),
  exit: (c) => {
    if (c !== 0) process.exitCode = c;
  },
};

export function tokensGroup(
  io: TokensIo = processIo,
): KnowledgeServerSubcommand {
  const fileOf = (o: Record<string, unknown>): string | null => {
    const f = (o.file as string | undefined) ?? io.env[FILE_ENV];
    if (f && f.trim()) return f;
    io.err(`knowledge-server: pass --file or set ${FILE_ENV}`);
    return null;
  };
  const guard = async (fn: () => Promise<number>) => {
    try {
      io.exit(await fn());
    } catch (e) {
      io.err(`knowledge-server: ${e instanceof Error ? e.message : e}`);
      io.exit(2);
    }
  };
  return {
    name: "tokens",
    description: "Manage static tokens in the tokens file",
    configure(g: Command) {
      g.command("create")
        .description("Add a token; prints it once (only its hash is stored)")
        .option("--file <path>", `tokens file (env ${FILE_ENV})`)
        .requiredOption("--id <id>", "token id")
        .option("--tenant <id>", "tenant", "default")
        .requiredOption("--subject <subject>", "principal subject")
        .option(
          "--scope <scope>",
          "knowledge:read|write|admin (repeatable)",
          collect,
        )
        .option("--namespace <ns>", "namespace (repeatable) or '*'", collect)
        .option(
          "--project <pid>",
          "restrict to a project (repeatable)",
          collect,
        )
        .option("--expires <iso>", "expiry, ISO 8601 with offset")
        .action((o: Record<string, unknown>) =>
          guard(async () => {
            const file = fileOf(o);
            if (!file) return 2;
            const { addToken } =
              await import("../../knowledge/server/tokens-admin.js");
            const ns = (o.namespace as string[] | undefined) ?? [];
            const { token } = addToken(file, {
              id: String(o.id),
              tenant: String(o.tenant),
              subject: String(o.subject),
              scopes: (o.scope as string[] | undefined) ?? [],
              namespaces: ns.length === 1 && ns[0] === "*" ? "*" : ns,
              projects: o.project as string[] | undefined,
              expiresAt: o.expires as string | undefined,
            });
            io.out(token);
            io.err("(the token is shown once; only its hash is stored)");
            return 0;
          }),
        );
      g.command("list")
        .description("List tokens (never hashes)")
        .option("--file <path>", `tokens file (env ${FILE_ENV})`)
        .option("--json", "print JSON")
        .action((o: Record<string, unknown>) =>
          guard(async () => {
            const file = fileOf(o);
            if (!file) return 2;
            const { listTokens } =
              await import("../../knowledge/server/tokens-admin.js");
            const tokens = listTokens(file);
            if (o.json) {
              io.out(JSON.stringify({ tokens }));
              return 0;
            }
            for (const t of tokens) {
              const ns = t.namespaces === "*" ? "*" : t.namespaces.join(",");
              io.out(
                `${t.id}\t${t.tenant}\t${t.subject}\t${t.scopes.join(",")}\t${ns}\t${t.expiresAt ?? "-"}`,
              );
            }
            return 0;
          }),
        );
      g.command("revoke <id>")
        .description("Remove a token by id")
        .option("--file <path>", `tokens file (env ${FILE_ENV})`)
        .action((id: string, o: Record<string, unknown>) =>
          guard(async () => {
            const file = fileOf(o);
            if (!file) return 2;
            const { revokeToken } =
              await import("../../knowledge/server/tokens-admin.js");
            if (!revokeToken(file, id)) {
              io.err(`knowledge-server: no token with id ${id}`);
              return 1;
            }
            io.out(`revoked ${id}`);
            return 0;
          }),
        );
    },
    async action() {
      io.err("usage: sentinal knowledge-server tokens --help");
      io.exit(2);
    },
  };
}
