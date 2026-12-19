/**
 * `sentinal knowledge-server <subcommand>` definitions. The command tree is
 * built from this list, so later phases add subcommands here without
 * touching `src/cli/index.ts` — Phase 4 appends `canary`
 * (knowledge-server-canary.ts), `tokens`, `namespaces`, `projects` and
 * `aliases`.
 *
 * Actions import the server lazily: nothing server-side loads for other
 * `sentinal` commands.
 */
import type { Command } from "commander";
import { adminGroups } from "./knowledge-server-admin.js";
import { canary } from "./knowledge-server-canary.js";
import { tokensGroup } from "./knowledge-server-tokens.js";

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
    const { createJsonLogger } = await import("../../knowledge/server/log.js");
    // Redacting JSON lines: info → stdout, warn/error → stderr.
    const logLine = createJsonLogger({
      write: (line, level) =>
        void (level === "info" ? process.stdout : process.stderr).write(line),
    });
    let server: Awaited<ReturnType<typeof startServer>>;
    let drainMs = 0;
    try {
      const env = { ...process.env };
      if (opts.port !== undefined) env[`${PREFIX}PORT`] = String(opts.port);
      if (opts.bind !== undefined) env[`${PREFIX}BIND`] = String(opts.bind);
      if (opts.role !== undefined) env[`${PREFIX}ROLE`] = String(opts.role);
      const cfg = loadServerConfig(env);
      drainMs = cfg.drainMs;
      server = await startServer(cfg, {
        version,
        log: logLine,
      });
    } catch (e) {
      fail(e);
    }
    // Exit only after stop() resolves (ONNX must not be mid-inference),
    // but never later than DRAIN_MS + STOP_GRACE_MS.
    const { installShutdown } =
      await import("../../knowledge/server/shutdown.js");
    installShutdown({ stop: () => server.stop(), drainMs, log: logLine });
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
  canary,
  tokensGroup(),
  ...adminGroups(),
];
