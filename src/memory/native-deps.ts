/**
 * Native Dependency Resolution
 *
 * `@xenova/transformers`, `@huggingface/transformers` (v3, `<deps>/hf3`) and
 * `sqlite-vec` cannot live inside `bun --compile`
 * binaries (native .node/.dylib artifacts resolve from node_modules, which
 * does not exist inside a standalone executable). Both are therefore marked
 * external at build time, and this module resolves them at runtime:
 *
 *   1. Bare import — works when running from source (repo node_modules)
 *   2. ~/.sentinal/deps/node_modules — provisioned by `sentinal memory setup`
 *
 * All resolvers degrade to null; `nativeDepsStatus()` reports what's missing
 * with the remediation command so callers can surface it loudly.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { platform, arch } from "node:os";
import { getSentinalHome } from "./db-path.js";
import type { TransformersV3Module } from "../retrieval/types.js";

export type { TransformersV3Module };

// ─── Constants ────────────────────────────────────────────────────────────────

/**
 * Where `sentinal memory setup` installs runtime deps for compiled binaries
 * (`$SENTINAL_HOME/deps`, D2 seam — defaults to `~/.sentinal/deps`).
 * Read fresh on every call — prefer this over the DEPS_DIR constant.
 */
export function getDepsDir(): string {
  return join(getSentinalHome(), "deps");
}

/**
 * @deprecated Load-time constant kept only for existing consumers
 * (`setup.ts`, `setup-bundle.ts` — outside Task 10's ownership). It routes
 * through the SENTINAL_HOME seam but does NOT re-read the env var after
 * module load; use `getDepsDir()` in new code.
 */
export const DEPS_DIR = getDepsDir();

/** Self-contained transformers bundle, relative to the deps dir. */
export const BUNDLE_REL_PATH = join("bundle", "transformers.bundle.mjs");

export const SETUP_HINT = "Run: sentinal memory setup";

// ─── Types ────────────────────────────────────────────────────────────────────

/** Minimal surface of @xenova/transformers that we use. */
export interface TransformersModule {
  pipeline: (task: string, model?: string) => Promise<unknown>;
  env: {
    allowLocalModels?: boolean;
    allowRemoteModels?: boolean;
    useBrowserCache?: boolean;
    cacheDir?: string;
  };
}

interface SqliteVecModule {
  getLoadablePath: () => string;
}

export interface ResolveOptions {
  /** Injectable importer for tests. Defaults to dynamic import(). */
  importer?: (specifier: string) => Promise<unknown>;
  /** Override deps directory for tests. Defaults to getDepsDir(). */
  depsDir?: string;
  /** Collector for resolution error details (diagnosis). */
  errors?: string[];
}

export interface NativeDepsStatus {
  transformers: boolean;
  sqliteVec: boolean;
  /** `@huggingface/transformers` v3 — present only when requested (`includeV3`). */
  transformersV3?: boolean;
  /** Remediation command when anything is missing, null when all available. */
  hint: string | null;
  /** Captured resolution errors (empty when everything resolved). */
  errors: string[];
}

// ─── Resolution ───────────────────────────────────────────────────────────────

const defaultImporter = (specifier: string): Promise<unknown> =>
  import(specifier);

/**
 * Resolve @xenova/transformers: bare import, then the deps-dir entry point
 * (read from its package.json `module`/`main` field). Returns null when
 * unavailable — callers surface SETUP_HINT.
 */
export async function resolveTransformers(
  opts: ResolveOptions = {},
): Promise<TransformersModule | null> {
  const importer = opts.importer ?? defaultImporter;
  const depsDir = opts.depsDir ?? getDepsDir();
  const errors = opts.errors;

  try {
    return (await importer("@xenova/transformers")) as TransformersModule;
  } catch (e) {
    errors?.push(`transformers bare import: ${(e as Error).message}`);
  }

  // Self-contained bundle (built by `sentinal memory setup`) — the ONLY
  // variant that loads inside compiled binaries, where node_modules
  // resolution for external modules' bare imports is unavailable.
  try {
    const bundlePath = join(depsDir, BUNDLE_REL_PATH);
    if (existsSync(bundlePath)) {
      return (await importer(
        pathToFileURL(bundlePath).href,
      )) as TransformersModule;
    }
    errors?.push(`transformers bundle: ${bundlePath} not found`);
  } catch (e) {
    errors?.push(`transformers bundle import: ${(e as Error).message}`);
  }

  try {
    const pkgDir = join(depsDir, "node_modules", "@xenova", "transformers");
    const pkgJsonPath = join(pkgDir, "package.json");
    if (!existsSync(pkgJsonPath)) {
      errors?.push(`transformers deps dir: ${pkgJsonPath} not found`);
      return null;
    }
    const pkg = JSON.parse(readFileSync(pkgJsonPath, "utf-8")) as {
      module?: string;
      main?: string;
    };
    const entry = pkg.module ?? pkg.main;
    if (!entry) {
      errors?.push("transformers deps dir: package.json has no main/module");
      return null;
    }
    const entryUrl = pathToFileURL(join(pkgDir, entry)).href;
    return (await importer(entryUrl)) as TransformersModule;
  } catch (e) {
    errors?.push(`transformers deps dir import: ${(e as Error).message}`);
  }

  // Last resort for compiled binaries: dynamic import() of external files
  // does not walk node_modules for the file's OWN bare imports, but a
  // createRequire anchored inside the deps dir does (Bun supports require()
  // of ESM). Only attempted when the import() path failed.
  try {
    const { createRequire } = await import("node:module");
    const anchor = join(depsDir, "node_modules", "sentinal-anchor.cjs");
    const req = createRequire(anchor);
    return req("@xenova/transformers") as TransformersModule;
  } catch (e) {
    errors?.push(`transformers createRequire: ${(e as Error).message}`);
    return null;
  }
}

/** npm publishes per-platform packages: sqlite-vec-darwin-arm64 etc. */
function sqliteVecPlatformPackage(): string {
  return `sqlite-vec-${platform()}-${arch()}`;
}

/**
 * Resolve the sqlite-vec loadable extension path: bare import's
 * getLoadablePath(), then the platform package inside the deps dir.
 */
export async function resolveSqliteVecPath(
  opts: ResolveOptions = {},
): Promise<string | null> {
  const importer = opts.importer ?? defaultImporter;
  const depsDir = opts.depsDir ?? getDepsDir();
  const errors = opts.errors;

  try {
    const mod = (await importer("sqlite-vec")) as SqliteVecModule;
    const path = mod.getLoadablePath();
    if (path && existsSync(path)) return path;
    if (path && opts.importer) return path; // injected importer in tests
  } catch (e) {
    errors?.push(`sqlite-vec bare import: ${(e as Error).message}`);
  }

  const ext = platform() === "darwin" ? ".dylib" : ".so";
  const fallback = join(
    depsDir,
    "node_modules",
    sqliteVecPlatformPackage(),
    `vec0${ext}`,
  );
  if (existsSync(fallback)) return fallback;
  errors?.push(`sqlite-vec deps dir: ${fallback} not found`);
  return null;
}

// ─── @huggingface/transformers v3 (retrieval core) ────────────────────────────

/**
 * v3 is provisioned in its OWN directory: its onnxruntime-node (1.21) and
 * v2's (1.14) would both claim `<deps>/bin/napi-v3/…/onnxruntime_binding.node`.
 */
export const HF3_DIR_NAME = "hf3";

/** Self-contained v3 bundle, relative to the deps dir. */
export const HF3_BUNDLE_REL_PATH = join(
  HF3_DIR_NAME,
  "bundle",
  "transformers.bundle.mjs",
);

function asV3Module(mod: unknown): TransformersV3Module | null {
  const m = mod as Partial<TransformersV3Module> | null;
  return m && typeof m.pipeline === "function" && m.env
    ? (m as TransformersV3Module)
    : null;
}

/**
 * Resolve `@huggingface/transformers` v3: bare import (running from source),
 * then the self-contained bundle built by `sentinal memory setup`. No
 * node_modules / createRequire fallbacks: the 2026-12-18 spike showed a
 * compiled binary cannot resolve an external file's own bare imports.
 * Returns null when unavailable. This is the loader the retrieval core's
 * embedder is given (it never imports transformers itself).
 */
export async function resolveTransformersV3(
  opts: ResolveOptions = {},
): Promise<TransformersV3Module | null> {
  const importer = opts.importer ?? defaultImporter;
  const depsDir = opts.depsDir ?? getDepsDir();
  const errors = opts.errors;

  const attempt = async (label: string, spec: string) => {
    const mod = asV3Module(await importer(spec));
    if (!mod) errors?.push(`${label}: module has no pipeline()`);
    return mod;
  };

  try {
    const mod = await attempt(
      "transformers v3 bare import",
      "@huggingface/transformers",
    );
    if (mod) return mod;
  } catch (e) {
    errors?.push(`transformers v3 bare import: ${(e as Error).message}`);
  }

  const bundlePath = join(depsDir, HF3_BUNDLE_REL_PATH);
  if (!existsSync(bundlePath)) {
    errors?.push(`transformers v3 bundle: ${bundlePath} not found`);
    return null;
  }
  try {
    return await attempt(
      "transformers v3 bundle",
      pathToFileURL(bundlePath).href,
    );
  } catch (e) {
    errors?.push(`transformers v3 bundle import: ${(e as Error).message}`);
    return null;
  }
}

/**
 * The default v3 loader, exported under the name an embedder Worker expects
 * (`loaderModule` = this file's URL — see src/retrieval/embedder-worker.ts).
 */
export function loadTransformers(): Promise<TransformersV3Module | null> {
  return resolveTransformersV3();
}

export interface StatusOptions extends ResolveOptions {
  /** Also resolve v3 (reported as `transformersV3`; never affects `hint`). */
  includeV3?: boolean;
}

/** Availability report with remediation hint. */
export async function nativeDepsStatus(
  opts: StatusOptions = {},
): Promise<NativeDepsStatus> {
  const errors: string[] = [];
  const optsWithErrors = { ...opts, errors };
  const [transformers, sqliteVecPath, v3] = await Promise.all([
    resolveTransformers(optsWithErrors),
    resolveSqliteVecPath(optsWithErrors),
    opts.includeV3 ? resolveTransformersV3(optsWithErrors) : undefined,
  ]);
  const transformersOk = transformers !== null;
  const sqliteVecOk = sqliteVecPath !== null;
  return {
    transformers: transformersOk,
    sqliteVec: sqliteVecOk,
    ...(opts.includeV3 ? { transformersV3: v3 != null } : {}),
    // `hint` still keys on v2 for existing callers; v3 is reported via
    // `transformersV3` (setup requires it since Phase 10).
    hint: transformersOk && sqliteVecOk ? null : SETUP_HINT,
    errors,
  };
}
