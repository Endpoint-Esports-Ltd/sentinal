/**
 * `sentinal knowledge-server <subcommand>` definitions. The command tree is
 * built from this list, so later phases add subcommands here without
 * touching `src/cli/index.ts` — Phase 4 appends `tokens`, `namespaces` and
 * `aliases`.
 *
 * Actions import the server lazily: nothing server-side loads for other
 * `sentinal` commands.
 */
import type { Command } from "commander";

export interface KnowledgeServerSubcommand {
  name: string;
  description: string;
  /** Add options to the subcommand. */
  configure(cmd: Command): void;
  action(
    opts: Record<string, unknown>,
    ctx: { version: string },
  ): Promise<void>;
}

const PREFIX = "SENTINAL_KNOWLEDGE_SERVER_";

function fail(e: unknown): never {
  console.error(`knowledge-server: ${e instanceof Error ? e.message : e}`);
  process.exit(1);
}

function logLine(
  level: "info" | "warn" | "error",
  message: string,
  fields?: Record<string, unknown>,
): void {
  const line = JSON.stringify({
    time: new Date().toISOString(),
    level,
    message,
    ...fields,
  });
  if (level === "info") console.log(line);
  else console.error(line);
}

const serve: KnowledgeServerSubcommand = {
  name: "serve",
  description: "Run the knowledge server (HTTP API and/or embed queue)",
  configure(cmd) {
    cmd
      .option("--port <port>", `listen port (env ${PREFIX}PORT, default 7433)`)
      .option(
        "--bind <host>",
        `bind address (env ${PREFIX}BIND, default 127.0.0.1)`,
      )
      .option(
        "--role <role>",
        `all | api | embed (env ${PREFIX}ROLE, default all)`,
      );
  },
  async action(opts, { version }) {
    const { loadServerConfig } =
      await import("../../knowledge/server/config.js");
    const { startServer } = await import("../../knowledge/server/serve.js");
    let server: Awaited<ReturnType<typeof startServer>>;
    try {
      const env = { ...process.env };
      if (opts.port !== undefined) env[`${PREFIX}PORT`] = String(opts.port);
      if (opts.bind !== undefined) env[`${PREFIX}BIND`] = String(opts.bind);
      if (opts.role !== undefined) env[`${PREFIX}ROLE`] = String(opts.role);
      server = await startServer(loadServerConfig(env), {
        version,
        log: logLine,
      });
    } catch (e) {
      fail(e);
    }
    let closing = false;
    const shutdown = (signal: string) => {
      if (closing) return;
      closing = true;
      logLine("info", "shutting down", { signal });
      // Exit only after stop() resolves (ONNX must not be mid-inference).
      server.stop().then(
        () => process.exit(0),
        (e) => {
          logLine("error", "shutdown failed", { error: String(e) });
          process.exit(1);
        },
      );
    };
    process.on("SIGTERM", () => shutdown("SIGTERM"));
    process.on("SIGINT", () => shutdown("SIGINT"));
  },
};

const migrate: KnowledgeServerSubcommand = {
  name: "migrate",
  description: "Apply database migrations (as the owner role)",
  configure(cmd) {
    cmd
      .option(
        "--app-role <name>",
        `role granted DML (env ${PREFIX}APP_ROLE, default sentinal_app)`,
      )
      .option(
        "--status",
        "print applied/latest; exit 1 when migrations are pending",
      );
  },
  async action(opts) {
    const { SQL } = await import("bun");
    const { loadServerConfig, requireDatabaseUrl } =
      await import("../../knowledge/server/config.js");
    const { runMigrations, migrationStatus } =
      await import("../../knowledge/server/storage/pg/migrate.js");
    let code = 0;
    let sql: InstanceType<typeof SQL> | null = null;
    try {
      const env = { ...process.env };
      if (opts.appRole !== undefined)
        env[`${PREFIX}APP_ROLE`] = String(opts.appRole);
      const cfg = loadServerConfig(env);
      sql = new SQL({ url: requireDatabaseUrl(cfg, "migrate"), max: 1 });
      if (opts.status) {
        const s = await migrationStatus(sql);
        console.log(`applied ${s.applied} / latest ${s.latest}`);
        if (s.applied < s.latest) code = 1;
      } else {
        const r = await runMigrations(sql, { appRole: cfg.appRole });
        console.log(
          r.applied.length
            ? `applied migrations: ${r.applied.join(", ")}`
            : "database is up to date",
        );
      }
    } catch (e) {
      console.error(`knowledge-server: ${e instanceof Error ? e.message : e}`);
      code = 1;
    } finally {
      await sql?.close();
    }
    process.exit(code);
  },
};

export const KNOWLEDGE_SERVER_SUBCOMMANDS: KnowledgeServerSubcommand[] = [
  serve,
  migrate,
];
