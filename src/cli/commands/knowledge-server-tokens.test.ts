import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { hashToken } from "../../knowledge/auth/index.js";
import { tokensGroup } from "./knowledge-server-tokens.js";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "p4-cli-tokens-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function harness(env: Record<string, string | undefined> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  let code = 0;
  const program = new Command().exitOverride();
  const root = program.command("knowledge-server");
  const g = tokensGroup({
    env,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    exit: (c) => {
      code = c;
    },
  });
  g.configure(root.command(g.name).description(g.description));
  const parse = (...argv: string[]) =>
    program.parseAsync(["node", "sentinal", "knowledge-server", ...argv]);
  return { out, err, parse, root, code: () => code };
}

describe("tokens group", () => {
  it("should create a token, print it once and store only its hash", async () => {
    const file = join(dir, "tokens.json");
    const h = harness();
    await h.parse(
      "tokens",
      "create",
      "--file",
      file,
      "--id",
      "ci",
      "--subject",
      "ci-agents",
      "--scope",
      "knowledge:read",
      "--scope",
      "knowledge:write",
      "--namespace",
      "endpoint",
      "--expires",
      "2027-12-31T23:59:59Z",
    );
    expect(h.code()).toBe(0);
    expect(h.out).toHaveLength(1);
    const token = h.out[0]!;
    expect(token.startsWith("skt_")).toBe(true);
    const text = readFileSync(file, "utf8");
    expect(text).not.toContain(token);
    const entry = JSON.parse(text).tokens[0];
    expect(entry.sha256).toBe(hashToken(token));
    expect(entry).toMatchObject({
      id: "ci",
      subject: "ci-agents",
      tenant: "default",
      scopes: ["knowledge:read", "knowledge:write"],
      namespaces: ["endpoint"],
      expiresAt: "2027-12-31T23:59:59Z",
    });
    // The reminder goes to stderr, so `token=$(… tokens create …)` is clean.
    expect(h.err.join("\n")).toContain("shown once");
  });

  it("should default the file to TOKENS_FILE and accept --namespace '*'", async () => {
    const file = join(dir, "env.json");
    const h = harness({ SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE: file });
    await h.parse(
      "tokens",
      "create",
      "--id",
      "ops",
      "--subject",
      "ops",
      "--scope",
      "knowledge:admin",
      "--namespace",
      "*",
    );
    expect(h.code()).toBe(0);
    expect(JSON.parse(readFileSync(file, "utf8")).tokens[0].namespaces).toBe(
      "*",
    );
    const l = harness({ SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE: file });
    await l.parse("tokens", "list", "--json");
    const listed = JSON.parse(l.out[0]!);
    expect(listed.tokens[0].id).toBe("ops");
    expect(listed.tokens[0].sha256).toBeUndefined();
    const r = harness({ SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE: file });
    await r.parse("tokens", "revoke", "ops");
    expect(r.code()).toBe(0);
    const again = harness({ SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE: file });
    await again.parse("tokens", "revoke", "ops");
    expect(again.code()).toBe(1);
  });

  it("should fail without a file or with an invalid entry", async () => {
    const h = harness();
    await h.parse("tokens", "list");
    expect(h.code()).toBe(2);
    expect(h.err.join("\n")).toContain("TOKENS_FILE");
    const bad = harness();
    await bad.parse(
      "tokens",
      "create",
      "--file",
      join(dir, "t.json"),
      "--id",
      "x",
      "--subject",
      "s",
      "--scope",
      "knowledge:everything",
      "--namespace",
      "endpoint",
    );
    expect(bad.code()).toBe(2);
    expect(bad.out).toEqual([]);
  });

  it("should list create, list and revoke in --help", () => {
    const { root } = harness();
    expect(
      root.commands
        .find((c) => c.name() === "tokens")!
        .commands.map((c) => c.name()),
    ).toEqual(["create", "list", "revoke"]);
  });
});
