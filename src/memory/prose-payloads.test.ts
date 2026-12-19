/**
 * Schema ↔ prose contract (Phase 6, Task 14): every `memory_save` /
 * `memory_search` / `memory_timeline` / `memory_share` / `memory_get`
 * parameter the shipped rules document — in a "Key Params" table row or in an
 * example call — must exist in that tool's REGISTERED input schema (read via
 * `listTools`, never grepped from source), and every enum value an example
 * passes must be accepted. See the `sentinal-schema-prose-drift` skill.
 */
import { describe, it, expect, beforeAll } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { MemoryStore } from "./store.js";
import { registerMemoryTools } from "./mcp-tools.js";

const ROOT = join(import.meta.dir, "..", "..");
const FILES = [
  "mcp-servers.md",
  "sentinal-memory.md",
  "team-sharing.md",
].flatMap((f) =>
  ["claude-code", "opencode"].map((t) => join("targets", t, "rules", f)),
);
const TOOLS = [
  "memory_save",
  "memory_search",
  "memory_timeline",
  "memory_share",
  "memory_get",
];

type Props = Record<string, { enum?: unknown[] }>;
const schemas: Record<string, Props> = {};

beforeAll(async () => {
  const store = new MemoryStore(":memory:");
  const server = new McpServer({ name: "t", version: "0" });
  registerMemoryTools(server, { store });
  const client = new Client({ name: "c", version: "0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(a), client.connect(b)]);
  for (const t of (await client.listTools()).tools) {
    schemas[t.name] = (t.inputSchema.properties ?? {}) as Props;
  }
  await client.close();
  store.close();
});

/** `{tool, param, value?}` for every documented parameter. */
export function documentedParams(
  text: string,
): Array<{ tool: string; param: string; value?: string; where: string }> {
  const out: Array<{
    tool: string;
    param: string;
    value?: string;
    where: string;
  }> = [];
  for (const line of text.split("\n")) {
    // Key Params table: | `memory_search` | `query` (required), `project` … |
    const row = /^\|\s*`(memory_[a-z]+)`\s*\|(.*)\|\s*$/.exec(line);
    if (row && TOOLS.includes(row[1]!)) {
      for (const m of row[2]!.matchAll(/`([a-zA-Z]+)`/g)) {
        out.push({ tool: row[1]!, param: m[1]!, where: line.trim() });
      }
    }
    // Example calls: memory_save(title="…", visibility="private") or
    // memory_search({query, scope: "related"}).
    for (const call of line.matchAll(/\b(memory_[a-z]+)\(([^)]*)\)/g)) {
      if (!TOOLS.includes(call[1]!)) continue;
      const args = call[2]!.replace(/^\{|\}$/g, "");
      for (const m of args.matchAll(
        /(?:^|[,{\s])([a-zA-Z]+)\s*(?:[=:]\s*("([^"]*)"|[^,}]+))?(?=\s*(?:,|$|\}))/g,
      )) {
        if (/^(id|ids|…)$/.test(m[1]!) && !m[2]) {
          // Positional placeholders like memory_update(id, …) are not params.
          if (call[1] !== "memory_get" && call[1] !== "memory_share") continue;
        }
        out.push({
          tool: call[1]!,
          param: m[1]!,
          value: m[3],
          where: call[0]!,
        });
      }
    }
  }
  return out;
}

describe("shipped memory prose ↔ registered schemas", () => {
  for (const f of FILES) {
    it(`${f}: every documented memory parameter exists`, () => {
      const text = readFileSync(join(ROOT, f), "utf-8");
      const found = documentedParams(text);
      for (const d of found) {
        const props = schemas[d.tool];
        expect(props, `${d.tool} is registered`).toBeDefined();
        expect(
          Object.keys(props!),
          `${f}: ${d.where} documents "${d.param}"`,
        ).toContain(d.param);
        const allowed = props![d.param]!.enum;
        if (allowed && d.value !== undefined) {
          expect(allowed, `${f}: ${d.where}`).toContain(d.value);
        }
      }
    });
  }

  it("should document the Phase 6 team fields", () => {
    const text = readFileSync(join(ROOT, FILES[0]!), "utf-8");
    const params = documentedParams(text).map((d) => `${d.tool}.${d.param}`);
    expect(params).toContain("memory_save.visibility");
    expect(params).toContain("memory_search.author");
    expect(params).toContain("memory_timeline.author");
  });

  it("should catch a param the schema lacks (self-check)", () => {
    const bogus = documentedParams('memory_save(title="x", colour="red")');
    expect(bogus.map((d) => d.param)).toEqual(["title", "colour"]);
    expect(Object.keys(schemas.memory_save!)).not.toContain("colour");
  });
});
