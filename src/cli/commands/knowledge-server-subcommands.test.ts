import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { KNOWLEDGE_SERVER_SUBCOMMANDS } from "./knowledge-server-subcommands.js";

describe("KNOWLEDGE_SERVER_SUBCOMMANDS", () => {
  it("should define serve and migrate with descriptions and actions", () => {
    for (const s of KNOWLEDGE_SERVER_SUBCOMMANDS) {
      expect(s.description.length).toBeGreaterThan(0);
      expect(typeof s.action).toBe("function");
      expect(typeof s.configure).toBe("function");
    }
    expect(KNOWLEDGE_SERVER_SUBCOMMANDS.map((s) => s.name)).toEqual([
      "serve",
      "migrate",
      "canary",
      "tokens",
      "namespaces",
      "projects",
      "aliases",
    ]);
  });

  it("should load the server lazily (no static server import)", () => {
    for (const f of [
      "knowledge-server-subcommands.ts",
      "knowledge-server-canary.ts",
      "knowledge-server-admin.ts",
      "knowledge-server-tokens.ts",
    ]) {
      const src = readFileSync(join(import.meta.dir, f), "utf8");
      // Type-only imports are erased; value imports must be lazy.
      expect(src).not.toMatch(
        /^import (?!type )[^;]*knowledge\/(server|auth)/m,
      );
    }
  });
});
