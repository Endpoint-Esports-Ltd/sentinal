/**
 * The server's import graph must never reach `bun:sqlite` (master plan,
 * "Reuse, don't fork"): the knowledge server runs on Postgres only, and a
 * stray import of the sidecar's store would drag SQLite and sqlite-vec into
 * the server.
 */
import { afterAll, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findForbiddenImport } from "./import-graph.js";

const HERE = import.meta.dir;

describe("findForbiddenImport (walker)", () => {
  const dir = mkdtempSync(join(tmpdir(), "sentinal-import-graph-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "sub"));
  writeFileSync(
    join(dir, "entry.ts"),
    `import { a } from "./sub/a.js";\nexport const x = a;\n`,
  );
  writeFileSync(
    join(dir, "sub", "a.ts"),
    `import type { Database } from "bun:sqlite";\nimport { b } from "../b.js";\nexport const a: Database | number = b;\n`,
  );
  writeFileSync(
    join(dir, "b.ts"),
    `import { Database } from "bun:sqlite";\nexport const b = Database ? 1 : 2;\n`,
  );
  writeFileSync(
    join(dir, "clean.ts"),
    `import type { Database } from "bun:sqlite";\nexport type D = Database;\n`,
  );

  it("should report the chain to a planted bun:sqlite import", () => {
    const chain = findForbiddenImport([join(dir, "entry.ts")], "bun:sqlite");
    expect(chain?.map((p) => p.replace(dir, ""))).toEqual([
      "/entry.ts",
      "/sub/a.ts",
      "/b.ts",
      "bun:sqlite",
    ]);
  });

  it("should ignore type-only imports", () => {
    expect(
      findForbiddenImport([join(dir, "clean.ts")], "bun:sqlite"),
    ).toBeNull();
  });
});

describe("knowledge server import graph", () => {
  it("should not reach bun:sqlite from the server entry points", () => {
    const chain = findForbiddenImport(
      [
        join(HERE, "index.ts"),
        join(HERE, "serve.ts"),
        join(HERE, "..", "protocol", "index.ts"),
        join(HERE, "..", "..", "cli", "commands", "knowledge-server.ts"),
      ],
      "bun:sqlite",
    );
    expect(chain).toBeNull();
  });
});
