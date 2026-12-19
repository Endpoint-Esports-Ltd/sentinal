/**
 * Deterministic entity extraction for `observation_entities`.
 *
 * Entities (files, their parent directories, code symbols, packages) let
 * session-start context boost observations about the files a session is
 * changing. Extraction is regex-based and deterministic — no LLM, so the
 * sidecar and the server always agree.
 */

export type EntityKind = "file" | "dir" | "symbol" | "package";

export interface Entity {
  kind: EntityKind;
  value: string;
}

export interface EntitySource {
  title: string;
  content: string;
  filePaths?: readonly string[];
}

/** Maximum directory levels recorded above a file. */
const MAX_DIR_LEVELS = 2;

/** Relative or absolute path with a file extension, not part of a URL. */
const PATH_RE =
  /(?<![\w:/.@-])(?:\.{0,2}\/|[A-Za-z]:\\|~\/)?(?:[\w.@-]+[/\\])+[\w.@-]+\.[A-Za-z0-9]{1,8}\b/g;
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
/** camelCase / PascalCase with an inner capital, or snake_case. */
const SYMBOL_RE =
  /\b(?:[a-z]+(?:[A-Z][a-z0-9]*)+|[A-Z][a-z0-9]+(?:[A-Z][a-z0-9]*)+|[a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g;
const BACKTICK_RE = /`([A-Za-z_$][\w$]*)`/g;
const SCOPED_PKG_RE = /(?<![\w/])@[a-z0-9][\w.-]*\/[a-z0-9][\w.-]*/g;
const IMPORT_PKG_RE =
  /\b(?:from|require\(|import\()\s*["']([^"'./][^"']*)["']/g;

function normalizeSlashes(p: string): string {
  return p.replace(/\\/g, "/");
}

function parentDirs(path: string): string[] {
  const parts = normalizeSlashes(path).split("/").filter(Boolean);
  parts.pop();
  const dirs: string[] = [];
  for (let i = parts.length; i > 0 && dirs.length < MAX_DIR_LEVELS; i--) {
    const dir = parts.slice(0, i).join("/");
    if (dir && dir !== "." && dir !== "..") dirs.push(dir);
  }
  return dirs;
}

/** Stable string key for an entity, e.g. `file:src/a.ts`. */
export function entityKey(e: Entity): string {
  return `${e.kind}:${e.value}`;
}

/** Packages: strip deep imports (`lodash/fp` → `lodash`, `@a/b/c` → `@a/b`). */
function packageName(spec: string): string | null {
  if (spec.startsWith("node:") || spec.startsWith("bun:")) return spec;
  const parts = spec.split("/");
  if (spec.startsWith("@")) {
    return parts.length >= 2 ? parts.slice(0, 2).join("/") : null;
  }
  return parts[0] || null;
}

/** Extract entities, sorted by key and deduped. */
export function extractEntities(obs: EntitySource): Entity[] {
  const found = new Map<string, Entity>();
  const add = (kind: EntityKind, value: string) => {
    const e = { kind, value };
    found.set(entityKey(e), e);
  };

  const text = `${obs.title}\n${obs.content}`.replace(URL_RE, " ");
  const files = [...(obs.filePaths ?? []), ...(text.match(PATH_RE) ?? [])].map(
    normalizeSlashes,
  );
  for (const f of files) {
    add("file", f);
    for (const d of parentDirs(f)) add("dir", d);
  }

  const withoutPaths = text.replace(PATH_RE, " ");
  for (const s of withoutPaths.match(SYMBOL_RE) ?? []) {
    if (s.length >= 4) add("symbol", s);
  }
  for (const m of withoutPaths.matchAll(BACKTICK_RE)) {
    const s = m[1]!;
    if (s.length >= 4 && /[A-Z_]/.test(s)) add("symbol", s);
  }

  for (const p of text.match(SCOPED_PKG_RE) ?? []) {
    const name = packageName(p.replace(/[.,;:]+$/, ""));
    if (name) add("package", name);
  }
  for (const m of text.matchAll(IMPORT_PKG_RE)) {
    const name = packageName(m[1]!);
    if (name) add("package", name);
  }

  return [...found.entries()]
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([, e]) => e);
}
