import { describe, expect, it } from "bun:test";
import { Command } from "commander";
import type { AdminCommand } from "../../knowledge/server/admin-ops.js";
import { adminGroups } from "./knowledge-server-admin.js";

const PID = "pid1_" + "a".repeat(64);
const PID2 = "pid1_" + "b".repeat(64);

function harness() {
  const calls: { cmd: AdminCommand; tenant: string; json: boolean }[] = [];
  const program = new Command().exitOverride();
  const root = program.command("knowledge-server");
  for (const g of adminGroups(async (cmd, o) => {
    calls.push({ cmd, ...o });
    return 0;
  })) {
    g.configure(root.command(g.name).description(g.description));
  }
  const parse = (...argv: string[]) =>
    program.parseAsync(["node", "sentinal", "knowledge-server", ...argv]);
  return { calls, parse, root };
}

describe("adminGroups", () => {
  it("should map namespaces subcommands to admin commands", async () => {
    const { calls, parse } = harness();
    await parse("namespaces", "create", "endpoint");
    await parse("namespaces", "list", "--tenant", "acme", "--json");
    await parse("namespaces", "delete", "endpoint");
    await parse(
      "namespaces",
      "set-rules",
      "endpoint",
      "--origin",
      "github.com/acme/*",
      "--origin",
      "gitlab.com/acme/*",
      "--project",
      PID,
      "--auto-promote",
      "3",
    );
    expect(calls).toEqual([
      {
        cmd: { kind: "namespaces.create", name: "endpoint" },
        tenant: "default",
        json: false,
      },
      { cmd: { kind: "namespaces.list" }, tenant: "acme", json: true },
      {
        cmd: { kind: "namespaces.delete", name: "endpoint" },
        tenant: "default",
        json: false,
      },
      {
        cmd: {
          kind: "namespaces.set-rules",
          name: "endpoint",
          rules: {
            projectIds: [PID],
            origins: ["github.com/acme/*", "gitlab.com/acme/*"],
            autoPromoteThreshold: 3,
          },
        },
        tenant: "default",
        json: false,
      },
    ]);
  });

  it("should clear auto-promotion with --auto-promote off", async () => {
    const { calls, parse } = harness();
    await parse("namespaces", "set-rules", "endpoint", "--auto-promote", "off");
    expect(calls[0]!.cmd).toEqual({
      kind: "namespaces.set-rules",
      name: "endpoint",
      rules: { projectIds: [], origins: [], autoPromoteThreshold: null },
    });
  });

  it("should map projects and aliases subcommands", async () => {
    const { calls, parse } = harness();
    await parse("projects", "assign", PID, "default", "--name", "repo-a");
    await parse("projects", "move", PID, "endpoint");
    await parse("projects", "list", "endpoint");
    await parse("aliases", "add", PID2, PID);
    await parse("aliases", "list");
    expect(calls.map((c) => c.cmd)).toEqual([
      {
        kind: "projects.assign",
        projectId: PID,
        namespace: "default",
        displayName: "repo-a",
      },
      { kind: "projects.move", projectId: PID, namespace: "endpoint" },
      { kind: "projects.list", namespace: "endpoint" },
      { kind: "aliases.add", aliasId: PID2, canonicalId: PID },
      { kind: "aliases.list" },
    ]);
  });

  it("should list every group and subcommand in --help", () => {
    const { root } = harness();
    const groups = root.commands.map((c) => c.name());
    expect(groups).toEqual(["namespaces", "projects", "aliases"]);
    const subs = (g: string) =>
      root.commands.find((c) => c.name() === g)!.commands.map((c) => c.name());
    expect(subs("namespaces")).toEqual([
      "create",
      "list",
      "delete",
      "set-rules",
    ]);
    expect(subs("projects")).toEqual(["assign", "move", "list"]);
    expect(subs("aliases")).toEqual(["add", "list"]);
  });
});
