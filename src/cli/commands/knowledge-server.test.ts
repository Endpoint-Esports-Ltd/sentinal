import { describe, expect, it } from "bun:test";
import { Command } from "commander";
import { registerKnowledgeServerCommand } from "./knowledge-server.js";
import { KNOWLEDGE_SERVER_SUBCOMMANDS } from "./knowledge-server-subcommands.js";

function tree() {
  const program = new Command();
  registerKnowledgeServerCommand(program);
  return program.commands.find((c) => c.name() === "knowledge-server")!;
}

describe("knowledge-server command", () => {
  it("should register one subcommand per list entry", () => {
    const names = tree().commands.map((c) => c.name());
    expect(names).toEqual(KNOWLEDGE_SERVER_SUBCOMMANDS.map((s) => s.name));
    expect(names).toEqual([
      "serve",
      "migrate",
      "canary",
      "tokens",
      "namespaces",
      "projects",
      "aliases",
    ]);
  });

  it("should expose the serve and migrate options", () => {
    const k = tree();
    const opts = (name: string) =>
      k.commands.find((c) => c.name() === name)!.options.map((o) => o.long);
    expect(opts("serve")).toEqual(["--port", "--bind", "--role"]);
    expect(opts("migrate")).toEqual(["--app-role", "--status"]);
    expect(opts("canary")).toEqual(["--targets"]);
  });

  it("should list every subcommand and admin group in --help", () => {
    const help = tree().helpInformation();
    for (const name of [
      "serve",
      "migrate",
      "canary",
      "tokens",
      "namespaces",
      "projects",
      "aliases",
    ]) {
      expect(help).toContain(name);
    }
  });
});
