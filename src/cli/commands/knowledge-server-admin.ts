/**
 * `sentinal knowledge-server namespaces|projects|aliases …` (Phase 4 Task
 * 12). Each subcommand maps its argv to an `AdminCommand` and hands it to a
 * runner; the default runner connects with `DATABASE_URL` as the app role,
 * goes through `createPgStorage` (RLS applies) and records `cli:<$USER>` as
 * the audit actor. The server is imported lazily (type imports only here).
 */
import type { Command } from "commander";
import type { AdminCommand } from "../../knowledge/server/admin-ops.js";
import type { KnowledgeServerSubcommand } from "./knowledge-server-subcommands.js";

export type AdminRunner = (
  cmd: AdminCommand,
  o: { tenant: string; json: boolean },
) => Promise<number>;

const collect = (v: string, prev: string[] = []) => [...prev, v];

/** The default runner: one connection, one command, exit code. */
export const pgAdminRunner: AdminRunner = async (cmd, o) => {
  const { SQL } = await import("bun");
  const { loadServerConfig, requireDatabaseUrl } =
    await import("../../knowledge/server/config.js");
  const { cliActor, runAdminCommand } =
    await import("../../knowledge/server/admin-ops.js");
  const { createPgStorage } =
    await import("../../knowledge/server/storage/pg/storage.js");
  let sql: InstanceType<typeof SQL> | null = null;
  try {
    const cfg = loadServerConfig(process.env);
    sql = new SQL({ url: requireDatabaseUrl(cfg, "serve"), max: 1 });
    const storage = createPgStorage(sql, {
      exactMaxRows: cfg.exactMaxRows,
      efSearch: cfg.efSearch,
    });
    return await runAdminCommand(
      {
        storage,
        scope: { tenantId: o.tenant, subject: cliActor(process.env) },
        json: o.json,
        out: (l) => console.log(l),
      },
      cmd,
    );
  } catch (e) {
    console.error(`knowledge-server: ${e instanceof Error ? e.message : e}`);
    return 1;
  } finally {
    await sql?.close();
  }
};

function common(cmd: Command): Command {
  return cmd
    .option("--tenant <id>", "tenant", "default")
    .option("--json", "print JSON");
}

type Opts = { tenant: string; json?: boolean };

function leaf(
  parent: Command,
  name: string,
  description: string,
  run: AdminRunner,
  build: (args: string[], opts: Record<string, unknown>) => AdminCommand,
  extra: (c: Command) => Command = (c) => c,
): void {
  const c = common(extra(parent.command(name).description(description)));
  c.action(async (...a: unknown[]) => {
    const opts = a[a.length - 2] as Opts & Record<string, unknown>;
    const args = a.slice(0, -2) as string[];
    const code = await run(build(args, opts), {
      tenant: opts.tenant,
      json: opts.json === true,
    });
    if (code !== 0) process.exitCode = code;
  });
}

function group(
  name: string,
  description: string,
  add: (cmd: Command) => void,
): KnowledgeServerSubcommand {
  return {
    name,
    description,
    configure: add,
    async action() {
      console.error(`usage: sentinal knowledge-server ${name} --help`);
      process.exitCode = 2;
    },
  };
}

export function adminGroups(
  run: AdminRunner = pgAdminRunner,
): KnowledgeServerSubcommand[] {
  const namespaces = group("namespaces", "Manage namespaces", (g) => {
    leaf(g, "create <name>", "Create a namespace", run, ([name]) => ({
      kind: "namespaces.create",
      name: name!,
    }));
    leaf(
      g,
      "list",
      "List namespaces with project counts and rules",
      run,
      () => ({
        kind: "namespaces.list",
      }),
    );
    leaf(
      g,
      "delete <name>",
      "Delete an empty namespace (never `default`)",
      run,
      ([name]) => ({ kind: "namespaces.delete", name: name! }),
    );
    leaf(
      g,
      "set-rules <name>",
      "Replace a namespace's assignment rules",
      run,
      ([name], o) => {
        const auto = o.autoPromote as string | undefined;
        return {
          kind: "namespaces.set-rules",
          name: name!,
          rules: {
            projectIds: (o.project as string[] | undefined) ?? [],
            origins: (o.origin as string[] | undefined) ?? [],
            ...(auto === undefined
              ? {}
              : { autoPromoteThreshold: auto === "off" ? null : Number(auto) }),
          },
        };
      },
      (c) =>
        c
          .option("--project <pid>", "project id rule (repeatable)", collect)
          .option("--origin <glob>", "origin glob rule (repeatable)", collect)
          .option(
            "--auto-promote <n|off>",
            "auto-promote private rows at the author's own use count",
          ),
    );
  });
  const projects = group("projects", "Manage project assignments", (g) => {
    leaf(
      g,
      "assign <projectId> <namespace>",
      "Assign an unassigned project",
      run,
      ([projectId, namespace], o) => ({
        kind: "projects.assign",
        projectId: projectId!,
        namespace: namespace!,
        ...(o.name ? { displayName: String(o.name) } : {}),
      }),
      (c) => c.option("--name <displayName>", "display name"),
    );
    leaf(
      g,
      "move <projectId> <namespace>",
      "Move a project to another namespace",
      run,
      ([projectId, namespace]) => ({
        kind: "projects.move",
        projectId: projectId!,
        namespace: namespace!,
      }),
    );
    leaf(
      g,
      "list <namespace>",
      "List a namespace's projects",
      run,
      ([namespace]) => ({ kind: "projects.list", namespace: namespace! }),
    );
  });
  const aliases = group("aliases", "Manage project id aliases", (g) => {
    leaf(
      g,
      "add <aliasId> <canonicalId>",
      "Alias a project id to a canonical one",
      run,
      ([aliasId, canonicalId]) => ({
        kind: "aliases.add",
        aliasId: aliasId!,
        canonicalId: canonicalId!,
      }),
    );
    leaf(g, "list", "List aliases", run, () => ({ kind: "aliases.list" }));
  });
  return [namespaces, projects, aliases];
}
