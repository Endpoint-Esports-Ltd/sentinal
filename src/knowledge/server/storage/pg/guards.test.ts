/**
 * Grep guards for the Phase 2 approval conditions:
 * (1) only `withEmbedScope` in tx.ts sets `sentinal.role`;
 * (3) `pgArray` in tx.ts is the only `sql.array` call;
 * plus: only the embed queue constructs queue/job scopes.
 */
import { describe, expect, it } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const SERVER = join(import.meta.dir, "..", "..");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) return sources(p);
    return p.endsWith(".ts") && !p.endsWith(".test.ts") ? [p] : [];
  });
}

function filesMatching(re: RegExp): string[] {
  return sources(SERVER)
    .filter((f) => re.test(readFileSync(f, "utf8")))
    .map((f) => relative(SERVER, f))
    .sort();
}

describe("storage guards", () => {
  it("should set sentinal.role only in tx.ts withEmbedScope/withPurgeScope", () => {
    expect(filesMatching(/sentinal\.role/)).toEqual([
      "storage/pg/schema-v2.ts",
      "storage/pg/schema.ts",
      "storage/pg/tx.ts",
    ]);
    const tx = readFileSync(join(SERVER, "storage/pg/tx.ts"), "utf8");
    const sets = tx.match(/set_config\('sentinal\.role'/g) ?? [];
    expect(sets.length).toBe(2);
    for (const name of ["withEmbedScope", "withPurgeScope"]) {
      const start = tx.indexOf(`export async function ${name}`);
      const fn = tx.slice(start, tx.indexOf("\n}\n", start));
      expect(fn).toContain("set_config('sentinal.role'");
    }
  });

  it("should call withPurgeScope only from purge.ts, which never reads content", () => {
    expect(filesMatching(/withPurgeScope\(/)).toEqual(["storage/pg/purge.ts"]);
    const code = readFileSync(join(SERVER, "storage/pg/purge.ts"), "utf8")
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/\/\/.*$/gm, "");
    expect(code).not.toMatch(/\b(title|content|metadata|SELECT)\b/);
    expect(code).toContain("visibility = 'private'");
  });

  it("should auto-promote only from the author-scoped markUsed path", () => {
    expect(filesMatching(/autoPromoteUsed\(/)).toEqual([
      "storage/pg/observations.ts",
      "storage/pg/team.ts",
    ]);
    const forbidden = filesMatching(/markUsed/).filter(
      (f) => f.startsWith("embed/") || /(purge|canary|maintenance)/.test(f),
    );
    expect(forbidden).toEqual([]);
  });

  it("should bind arrays only through pgArray", () => {
    expect(filesMatching(/\.array\(/)).toEqual(["storage/pg/tx.ts"]);
  });

  it("should build queue and job scopes only in the embed queue", () => {
    const callers = filesMatching(/\b(embedQueueScope|jobScope)\(/).filter(
      (f) => f !== "storage/types.ts" && !f.startsWith("storage/contract"),
    );
    expect(callers.every((f) => f === "embed/queue.ts")).toBe(true);
  });
});
