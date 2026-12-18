/**
 * Static import-graph walker (test support for import-graph.test.ts).
 * `Bun.Transpiler.scanImports` drops type-only imports, so only imports
 * that load at runtime are followed. Relative `.js` specifiers resolve to
 * their `.ts` sources; bare packages are leaves.
 */
import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const transpiler = new Bun.Transpiler({ loader: "ts" });

function resolveLocal(from: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null;
  const base = resolve(dirname(from), spec);
  const candidates = [
    base.replace(/\.js$/, ".ts"),
    base,
    `${base}.ts`,
    resolve(base, "index.ts"),
  ];
  return candidates.find((c) => c.endsWith(".ts") && existsSync(c)) ?? null;
}

/**
 * The first import chain from `entries` to `forbidden` (entry … importer,
 * then `forbidden`), or null when none exists.
 */
export function findForbiddenImport(
  entries: readonly string[],
  forbidden: string,
): string[] | null {
  const parent = new Map<string, string | null>();
  const queue: string[] = [];
  for (const e of entries) {
    parent.set(e, null);
    queue.push(e);
  }
  const chain = (file: string) => {
    const out = [file];
    for (let p = parent.get(file); p; p = parent.get(p)) out.unshift(p);
    return [...out, forbidden];
  };
  while (queue.length > 0) {
    const file = queue.shift()!;
    const imports = transpiler.scanImports(readFileSync(file, "utf8"));
    for (const { path: spec } of imports) {
      if (spec === forbidden) return chain(file);
      const next = resolveLocal(file, spec);
      if (next && !parent.has(next)) {
        parent.set(next, file);
        queue.push(next);
      }
    }
  }
  return null;
}
