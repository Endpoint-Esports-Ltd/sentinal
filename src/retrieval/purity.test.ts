/**
 * Purity guard for src/retrieval (master plan "Reuse, don't fork").
 *
 * The retrieval core is shared by the local sidecar (SQLite) and the
 * knowledge server (Postgres), so its import graph must reach neither:
 * no bun:sqlite, no Postgres client, no Bun.SQL, no transformers package
 * (the module is injected), and no src/memory / src/sidecar / src/knowledge
 * module except the two documented pure helpers. Imports are followed
 * TRANSITIVELY through relative specifiers.
 */

import { afterEach, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { tmpdir } from "node:os";

const FORBIDDEN_SPECIFIERS = [
  /^bun:sqlite$/,
  /^pg($|\/)/,
  /^postgres($|\/)/,
  /^@xenova\/transformers/,
  /^@huggingface\/transformers/,
  /^onnxruntime-/,
  /^sqlite-vec/,
];
const FORBIDDEN_CODE = [/\bBun\.SQL\b/, /\bnew\s+SQL\s*\(/];
const FORBIDDEN_DIRS = ["src/memory/", "src/sidecar/", "src/knowledge/"];
const ALLOWED_FILES = [
  "src/memory/sanitize.ts",
  "src/memory/dedupe-signature.ts",
];

const SPEC_RE =
  /(?:import|export)\s[^"'`]*?from\s*["']([^"']+)["']|import\s*\(\s*["']([^"']+)["']\s*\)|import\s+["']([^"']+)["']|require\(\s*["']([^"']+)["']\s*\)/g;

function specifiers(code: string): string[] {
  const out: string[] = [];
  for (const m of code.matchAll(SPEC_RE)) {
    const s = m[1] ?? m[2] ?? m[3] ?? m[4];
    if (s) out.push(s);
  }
  return out;
}

function resolveRelative(from: string, spec: string): string | null {
  const base = resolve(dirname(from), spec);
  for (const c of [
    base,
    base.replace(/\.js$/, ".ts"),
    `${base}.ts`,
    join(base, "index.ts"),
  ]) {
    if (existsSync(c) && c.endsWith(".ts")) return c;
  }
  return null;
}

/** Violations reachable from `entries`, as `file -> reason` strings. */
export function checkPurity(repoRoot: string, entries: string[]): string[] {
  const violations: string[] = [];
  const seen = new Set<string>();
  const queue = [...entries];
  while (queue.length) {
    const file = queue.shift()!;
    if (seen.has(file)) continue;
    seen.add(file);
    const rel = relative(repoRoot, file).replace(/\\/g, "/");
    if (
      FORBIDDEN_DIRS.some((d) => rel.startsWith(d)) &&
      !ALLOWED_FILES.includes(rel)
    ) {
      violations.push(`${rel}: reached from src/retrieval (forbidden module)`);
      continue;
    }
    const code = readFileSync(file, "utf-8");
    for (const re of FORBIDDEN_CODE) {
      if (re.test(code)) violations.push(`${rel}: uses ${re.source}`);
    }
    for (const spec of specifiers(code)) {
      if (spec.startsWith(".")) {
        const target = resolveRelative(file, spec);
        if (target) queue.push(target);
      } else if (FORBIDDEN_SPECIFIERS.some((re) => re.test(spec))) {
        violations.push(`${rel}: imports ${spec}`);
      }
    }
  }
  return violations;
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== "__fixtures__") out.push(...sourceFiles(p));
    } else if (
      entry.name.endsWith(".ts") &&
      !/\.(test|e2e|spec-e2e)\.ts$/.test(entry.name)
    ) {
      out.push(p);
    }
  }
  return out;
}

describe("src/retrieval purity", () => {
  const repoRoot = resolve(import.meta.dir, "..", "..");

  it("no non-test retrieval module reaches a database, a transformers package or a store module", () => {
    const entries = sourceFiles(import.meta.dir);
    expect(entries.length).toBeGreaterThan(10);
    expect(checkPurity(repoRoot, entries)).toEqual([]);
  });

  describe("the checker itself", () => {
    let tmp: string;
    afterEach(() => rmSync(tmp, { recursive: true, force: true }));

    function layout(files: Record<string, string>): string {
      tmp = mkdtempSync(join(tmpdir(), "purity-"));
      for (const [rel, code] of Object.entries(files)) {
        const p = join(tmp, rel);
        mkdirSync(dirname(p), { recursive: true });
        writeFileSync(p, code);
      }
      return tmp;
    }

    it("catches a TRANSITIVE store import through a helper", () => {
      const root = layout({
        "src/retrieval/a.ts": 'import { h } from "./helper.js";',
        "src/retrieval/helper.ts": 'export { x } from "../memory/store.js";',
        "src/memory/store.ts": 'import { Database } from "bun:sqlite";',
      });
      const v = checkPurity(root, [join(root, "src/retrieval/a.ts")]);
      expect(v).toEqual([
        "src/memory/store.ts: reached from src/retrieval (forbidden module)",
      ]);
    });

    it("catches bare forbidden packages, dynamic imports and Bun.SQL", () => {
      const root = layout({
        "src/retrieval/a.ts": [
          'import { Database } from "bun:sqlite";',
          'const t = await import("@huggingface/transformers");',
          "const sql = new Bun.SQL(url);",
        ].join("\n"),
      });
      const v = checkPurity(root, [join(root, "src/retrieval/a.ts")]);
      expect(v).toContain("src/retrieval/a.ts: imports bun:sqlite");
      expect(v).toContain(
        "src/retrieval/a.ts: imports @huggingface/transformers",
      );
      expect(v.some((x) => x.includes("Bun"))).toBe(true);
    });

    it("allows the two documented pure memory helpers and node builtins", () => {
      const root = layout({
        "src/retrieval/a.ts":
          'import "../memory/sanitize.js"; import { createHash } from "node:crypto";',
        "src/memory/sanitize.ts": "export const x = 1;",
      });
      expect(checkPurity(root, [join(root, "src/retrieval/a.ts")])).toEqual([]);
    });
  });
});
