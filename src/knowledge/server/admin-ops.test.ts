import { describe, expect, it } from "bun:test";
import { cliActor, runAdminCommand, type AdminCommand } from "./admin-ops.js";
import { createMemoryStorage } from "./storage/memory.js";

const PID = "pid1_" + "a".repeat(64);
const PID2 = "pid1_" + "b".repeat(64);

function harness(json = false) {
  const storage = createMemoryStorage();
  const lines: string[] = [];
  const scope = { tenantId: "default", subject: "cli:ops" };
  const run = (cmd: AdminCommand) =>
    runAdminCommand({ storage, scope, json, out: (l) => lines.push(l) }, cmd);
  return { storage, lines, scope, run };
}

describe("cliActor", () => {
  it("should be cli:<user>, with a safe fallback", () => {
    expect(cliActor({ USER: "alice" })).toBe("cli:alice");
    expect(cliActor({ LOGNAME: "bob" })).toBe("cli:bob");
    expect(cliActor({})).toBe("cli:unknown");
  });
});

describe("runAdminCommand", () => {
  it("should create, list and delete namespaces", async () => {
    const { run, lines } = harness();
    expect(await run({ kind: "namespaces.create", name: "endpoint" })).toBe(0);
    expect(await run({ kind: "namespaces.create", name: "endpoint" })).toBe(0);
    expect(lines.splice(0)).toEqual([
      "created namespace endpoint",
      "namespace endpoint already exists",
    ]);
    expect(await run({ kind: "namespaces.list" })).toBe(0);
    expect(lines.splice(0)).toEqual([
      "default\t0 projects",
      "endpoint\t0 projects",
    ]);
    expect(await run({ kind: "namespaces.delete", name: "default" })).toBe(1);
    expect(await run({ kind: "namespaces.delete", name: "nope" })).toBe(1);
    expect(await run({ kind: "namespaces.delete", name: "endpoint" })).toBe(0);
    expect(lines.splice(0)).toEqual([
      "namespace default is protected",
      "namespace nope not found",
      "deleted namespace endpoint",
    ]);
  });

  it("should set rules and refuse invalid input without echoing it", async () => {
    const { run, lines } = harness();
    await run({ kind: "namespaces.create", name: "endpoint" });
    lines.length = 0;
    expect(
      await run({
        kind: "namespaces.set-rules",
        name: "endpoint",
        rules: { origins: ["github.com/acme/*"], autoPromoteThreshold: 3 },
      }),
    ).toBe(0);
    expect(await run({ kind: "namespaces.list" })).toBe(0);
    expect(lines.at(-1)).toContain("origins github.com/acme/*");
    expect(lines.at(-1)).toContain("auto-promote 3");
    expect(
      await run({
        kind: "namespaces.set-rules",
        name: "endpoint",
        rules: { origins: ["NOT A GLOB secretvalue"] },
      }),
    ).toBe(2);
    expect(lines.at(-1)).toContain("invalid rules");
    expect(lines.join("\n")).not.toContain("secretvalue");
    expect(await run({ kind: "namespaces.create", name: "Bad Name" })).toBe(2);
  });

  it("should assign, move and list projects, audited as the cli actor", async () => {
    const { run, lines, storage, scope } = harness();
    await run({ kind: "namespaces.create", name: "endpoint" });
    expect(
      await run({
        kind: "projects.assign",
        projectId: PID,
        namespace: "default",
      }),
    ).toBe(0);
    expect(
      await run({
        kind: "projects.assign",
        projectId: PID,
        namespace: "endpoint",
      }),
    ).toBe(1);
    expect(
      await run({
        kind: "projects.assign",
        projectId: PID2,
        namespace: "ghost",
      }),
    ).toBe(1);
    expect(
      await run({
        kind: "projects.move",
        projectId: PID,
        namespace: "endpoint",
      }),
    ).toBe(0);
    expect(
      await run({
        kind: "projects.move",
        projectId: PID2,
        namespace: "endpoint",
      }),
    ).toBe(1);
    lines.length = 0;
    expect(await run({ kind: "projects.list", namespace: "endpoint" })).toBe(0);
    expect(lines).toHaveLength(1);
    expect(lines[0]!.startsWith(`${PID}\tendpoint`)).toBe(true);
    const audit = await storage.listAudit(scope, {
      limit: 10,
      namespaces: "*",
    });
    const actions = audit.map((a) => [a.action, a.actor]);
    expect(actions).toContainEqual(["project.assign", "cli:ops"]);
    expect(actions).toContainEqual(["project.move", "cli:ops"]);
    expect(actions).toContainEqual(["namespace.create", "cli:ops"]);
  });

  it("should add and list aliases", async () => {
    const { run, lines } = harness(true);
    await run({
      kind: "projects.assign",
      projectId: PID,
      namespace: "default",
    });
    expect(
      await run({ kind: "aliases.add", aliasId: PID2, canonicalId: PID }),
    ).toBe(0);
    expect(
      await run({ kind: "aliases.add", aliasId: PID, canonicalId: PID2 }),
    ).toBe(1);
    lines.length = 0;
    expect(await run({ kind: "aliases.list" })).toBe(0);
    const out = JSON.parse(lines[0]!);
    expect(out.aliases).toHaveLength(1);
    expect(out.aliases[0]).toMatchObject({ aliasId: PID2, canonicalId: PID });
  });

  it("should print JSON results with --json", async () => {
    const { run, lines } = harness(true);
    await run({ kind: "namespaces.create", name: "endpoint" });
    expect(JSON.parse(lines[0]!)).toEqual({
      status: "created",
      namespace: "endpoint",
    });
  });
});
