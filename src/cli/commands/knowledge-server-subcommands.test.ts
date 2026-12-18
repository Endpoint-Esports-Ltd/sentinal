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
    ]);
  });

  it("should load the server lazily (no static server import)", () => {
    const src = readFileSync(
      join(import.meta.dir, "knowledge-server-subcommands.ts"),
      "utf8",
    );
    expect(src).not.toMatch(/^import .*knowledge\/server/m);
  });
});
