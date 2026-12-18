import { describe, it, expect } from "bun:test";
import { Command } from "commander";
import { registerKnowledgeCommand } from "./knowledge.js";

function program() {
  const out: string[] = [];
  const p = new Command();
  p.exitOverride();
  p.configureOutput({
    writeOut: (s) => out.push(s),
    writeErr: (s) => out.push(s),
  });
  registerKnowledgeCommand(p);
  return { p, out };
}

describe("sentinal knowledge", () => {
  it("should list every client subcommand in --help", () => {
    const { p } = program();
    const k = p.commands.find((c) => c.name() === "knowledge")!;
    const help = k.helpInformation();
    for (const sub of [
      "servers",
      "assign",
      "status",
      "flush",
      "promote",
      "dead-letters",
      "login",
      "logout",
      "push",
    ]) {
      expect(help).toContain(sub);
    }
  });

  it("should expose the documented options", () => {
    const { p } = program();
    const k = p.commands.find((c) => c.name() === "knowledge")!;
    const sub = (n: string) => k.commands.find((c) => c.name() === n)!;
    const flags = (n: string) => sub(n).options.map((o) => o.long);
    expect(flags("assign")).toEqual(["--server", "--namespace"]);
    expect(flags("flush")).toEqual(["--timeout"]);
    expect(flags("promote")).toEqual(["--shared"]);
    expect(flags("dead-letters")).toEqual(["--requeue", "--drop", "--yes"]);
    expect(flags("login")).toEqual(["--route", "--issuer", "--client-id"]);
    expect(flags("logout")).toEqual(["--route"]);
    expect(flags("push")).toEqual([
      "--map",
      "--server",
      "--namespace",
      "--non-interactive",
      "--dry-run",
      "--timeout",
    ]);
  });
});
