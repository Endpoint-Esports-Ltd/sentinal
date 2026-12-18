/**
 * Portable project ID — decision D6 of
 * docs/plans/2026-12-18-distributed-knowledge-server.md.
 *
 * A project key that every checkout and clone of one repository derives
 * identically, on any machine and at any path, so an ephemeral agent's
 * knowledge outlives its job. Unlike `resolveProjectIdentity` (a local path,
 * the storage key of the local DB), this id is what goes on the wire.
 *
 * Precedence (first usable wins):
 *   1. `SENTINAL_PROJECT_ID` (env; process-wide — see the note on Phase 5)
 *   2. `.sentinal/project-id` in the MAIN checkout, under the trust rule
 *   3. the `origin` remote            → `pid1_`  + sha256("v1\n" + normalized)
 *   4. the only remote                → same
 *   5. the smallest root commit       → `pid1r_` + sha256("v1\n" + sha)
 *      (portable across clones, but SHARED BY FORKS: `forkAmbiguous`)
 *   6. the main checkout's path       → `pidl_`  + sha256("v1\n" + path)
 *      (local only, `portable: false`)
 *
 * Trust rule: a committed id file is honoured only when it equals the
 * remote-derived id, or when the USER opted in (portable-id-sources.ts
 * `readTrustOptIn`). Zero remotes is NOT an exception — a downloaded tarball
 * must not be able to claim another project's id (coordinator, 2026-12-18).
 *
 * Every worktree and subdirectory resolves to its main checkout's id: git runs
 * in, and the id file is read from, the main checkout (`canonicalProjectKey`).
 *
 * Never throws. ⛔ No import may reach `bun:sqlite` (OpenCode plugin bundle).
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { gitExec } from "../git/utils.js";
import { canonicalProjectKey } from "../sidecar/project-key.js";
import {
  readIdFile,
  readRemote,
  readRootCommit,
  readTrustOptIn,
  type Env,
  type FileReader,
  type GitRunner,
} from "./portable-id-sources.js";

export type PortableIdSource =
  "env" | "file" | "origin" | "remote" | "root-commit" | "path";

export type IdFileStatus =
  | "absent"
  | "matches-remote"
  | "trusted-opt-in"
  | "ignored-untrusted"
  | "invalid";

export interface PortableProjectId {
  id: string;
  source: PortableIdSource;
  /** Normalized network remote, e.g. `github.com/org/repo`. A hint only. */
  displayName: string | null;
  /** False only for `pidl_` path ids, which must not leave the machine. */
  portable: boolean;
  /** True for `pid1r_` root-commit ids: forks of the repo share them. */
  forkAmbiguous: boolean;
  /** What happened to `.sentinal/project-id`, whatever the final source. */
  idFile: IdFileStatus;
  warnings: string[];
}

export interface PortableIdDeps {
  git?: GitRunner;
  readFile?: FileReader;
  env?: Env;
  /** Main-checkout resolver (default: memoized `canonicalProjectKey`). */
  identity?: (cwd: string) => string;
  homedir?: () => string;
  exists?: (path: string) => boolean;
  /** Memoize even with injected deps (memo is always on with none). */
  memo?: boolean;
}

const ID_RE = /^pid(1|1r|l)_[0-9a-f]{64}$/;
const HASH_VERSION = "v1\n";

const sha256 = (s: string): string =>
  createHash("sha256").update(s).digest("hex");

/** Whether `s` has one of the wire formats the server accepts. */
export function isValidProjectId(s: string): boolean {
  return typeof s === "string" && ID_RE.test(s);
}

/** `pid1_` id of an already-normalized origin (see normalizeRemoteUrl). */
export function portableIdFromOrigin(normalizedOrigin: string): string {
  return `pid1_${sha256(HASH_VERSION + normalizedOrigin)}`;
}

function pathId(path: string): string {
  return `pidl_${sha256(HASH_VERSION + path)}`;
}

function defaultReadFile(path: string): string | null {
  try {
    return readFileSync(path, "utf-8");
  } catch {
    return null;
  }
}

const defaultGit: GitRunner = (args, cwd) => gitExec(args, cwd);

// ─── Memo (like canonicalProjectKey: 10 s TTL, 512 entries) ─────────────────

const MEMO_TTL_MS = 10_000;
const MEMO_MAX = 512;
const memo = new Map<string, { value: PortableProjectId; at: number }>();
const ENV_KEYS = [
  "SENTINAL_PROJECT_ID",
  "SENTINAL_TRUST_PROJECT_ID_FILE",
  "SENTINAL_KNOWLEDGE_CONFIG",
  "SENTINAL_HOME",
] as const;

/** Drop every memoized id (tests, or after changing remotes in-process). */
export function clearPortableIdCache(): void {
  memo.clear();
}

const copy = (r: PortableProjectId): PortableProjectId => ({
  ...r,
  warnings: [...r.warnings],
});

// ─── Resolution ─────────────────────────────────────────────────────────────

function resolve(root: string, d: Required<PortableIdDeps>): PortableProjectId {
  const warnings: string[] = [];
  const remote = readRemote(d.git, root);
  warnings.push(...remote.warnings);
  const remoteId = remote.normalized
    ? portableIdFromOrigin(remote.normalized)
    : null;
  const base = { displayName: remote.normalized, warnings };
  const result = (
    id: string,
    source: PortableIdSource,
    idFile: IdFileStatus,
  ): PortableProjectId => ({
    id,
    source,
    ...base,
    portable: !id.startsWith("pidl_"),
    forkAmbiguous: id.startsWith("pid1r_"),
    idFile,
  });

  // .sentinal/project-id — evaluated even when the env wins, for reporting.
  const fileValue = readIdFile(d.readFile, root);
  let idFile: IdFileStatus = "absent";
  if (fileValue !== undefined) {
    if (!isValidProjectId(fileValue)) {
      idFile = "invalid";
      warnings.push(
        ".sentinal/project-id does not contain a valid project id; it is ignored",
      );
    } else if (fileValue === remoteId) {
      idFile = "matches-remote";
    } else if (readTrustOptIn(d.env, d.readFile, d.homedir)) {
      idFile = "trusted-opt-in";
    } else {
      idFile = "ignored-untrusted";
      const why = remoteId
        ? "differs from the id derived from the remote"
        : "cannot be checked against a remote (the repository has no usable remote)";
      warnings.push(
        `.sentinal/project-id ${why} and is ignored; ` +
          "set trustProjectIdFiles: true in your knowledge.json or SENTINAL_TRUST_PROJECT_ID_FILE=1 to honour it",
      );
    }
  }

  const envValue = d.env.SENTINAL_PROJECT_ID?.trim();
  if (envValue) {
    if (isValidProjectId(envValue)) return result(envValue, "env", idFile);
    warnings.push(
      "SENTINAL_PROJECT_ID is not a valid project id; it is ignored",
    );
  }
  if (
    fileValue !== undefined &&
    (idFile === "matches-remote" || idFile === "trusted-opt-in")
  ) {
    return result(fileValue, "file", idFile);
  }
  if (remoteId && remote.source) return result(remoteId, remote.source, idFile);

  const rootCommit = readRootCommit(d.git, root);
  if (rootCommit) {
    warnings.push(
      "project id derived from the root commit: forks of this repository share it",
    );
    return result(
      `pid1r_${sha256(HASH_VERSION + rootCommit)}`,
      "root-commit",
      idFile,
    );
  }
  warnings.push(
    "no usable remote or commit: project id derived from the local path (not portable)",
  );
  return result(pathId(root), "path", idFile);
}

function withDefaults(
  deps: PortableIdDeps | undefined,
): Required<PortableIdDeps> {
  return {
    git: deps?.git ?? defaultGit,
    readFile: deps?.readFile ?? defaultReadFile,
    env: deps?.env ?? process.env,
    identity: deps?.identity ?? canonicalProjectKey,
    homedir: deps?.homedir ?? homedir,
    exists: deps?.exists ?? existsSync,
    memo: deps === undefined || deps.memo === true,
  };
}

/** Realpath when possible, so a symlinked path maps to the same local id. */
function realOrRaw(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function fallback(path: string, why: string): PortableProjectId {
  return {
    id: pathId(realOrRaw(path)),
    source: "path",
    displayName: null,
    portable: false,
    forkAmbiguous: false,
    idFile: "absent",
    warnings: [why],
  };
}

/**
 * The portable project id of the repository containing directory `cwd`.
 * ⛔ Pass a directory, never a file path. Never throws.
 */
export function portableProjectId(
  cwd: string,
  deps?: PortableIdDeps,
): PortableProjectId {
  const d = withDefaults(deps);
  let start = typeof cwd === "string" ? cwd : "";
  try {
    // process.cwd() throws when the working directory was deleted, which a
    // long-lived sidecar or MCP server can outlive — so it is inside the try.
    if (start.trim() === "") start = process.cwd();
    const root = d.identity(start) || start;
    const key = d.memo
      ? [root, ...ENV_KEYS.map((k) => d.env[k] ?? "")].join("\0")
      : null;
    if (key !== null) {
      const hit = memo.get(key);
      if (hit && Date.now() - hit.at < MEMO_TTL_MS) return copy(hit.value);
    }
    const value = resolve(root, d);
    if (key !== null) {
      if (memo.size >= MEMO_MAX) memo.clear();
      memo.set(key, { value: copy(value), at: Date.now() });
    }
    return value;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return fallback(
      start,
      `project id resolution failed (${msg}); using the path`,
    );
  }
}

/**
 * Map an existing local storage key (a canonical main-checkout path, e.g. a
 * memory row's `project_path` or a `related.json` entry) to its portable id —
 * for Phase 5's migration. A key whose directory no longer exists maps to its
 * `pidl_` path id without spawning git. Never throws.
 */
export function portableIdForProjectKey(
  pathKey: string,
  deps?: PortableIdDeps,
): PortableProjectId {
  const d = withDefaults(deps);
  const key = typeof pathKey === "string" ? pathKey.trim() : "";
  if (key === "") return fallback("", "blank project key; using an empty path");
  let exists: boolean;
  try {
    exists = d.exists(key);
  } catch {
    exists = false;
  }
  if (!exists) {
    return fallback(
      key,
      `project path ${key} does not exist; using its local path id (not portable)`,
    );
  }
  return portableProjectId(key, deps);
}
