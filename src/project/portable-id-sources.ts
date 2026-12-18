/**
 * Readers behind the portable project id (portable-id.ts): git remotes, the
 * root commit, the committed `.sentinal/project-id`, and the user's opt-in to
 * trust that file. Every reader takes its I/O as a parameter so the resolver
 * can be tested with fakes, and none of them throws on bad data (the resolver
 * still wraps them, because an injected runner may throw).
 *
 * ⛔ No import may reach `bun:sqlite` — this is bundled into the OpenCode
 * plugin once Phase 5 wires it in (asserted in portable-id.integration.test.ts).
 */

import { join } from "node:path";
import { isLocalRemote, normalizeRemoteUrl } from "./portable-id-normalize.js";

export type GitRunner = (
  args: string[],
  cwd: string,
) => { stdout: string; exitCode: number };

export type FileReader = (path: string) => string | null;

export type Env = Record<string, string | undefined>;

export interface RemoteInfo {
  /** At least one remote is configured, usable or not (trust rule input). */
  exists: boolean;
  /** Normalized network remote (the displayName), or null when unusable. */
  normalized: string | null;
  source: "origin" | "remote" | null;
  warnings: string[];
}

/** `name\turl (fetch)` lines of `git remote -v` (which applies insteadOf). */
function fetchUrls(stdout: string): Map<string, string> {
  const urls = new Map<string, string>();
  for (const line of stdout.split("\n")) {
    const m = /^(\S+)\t(.+) \(fetch\)$/.exec(line.trim());
    if (m && !urls.has(m[1])) urls.set(m[1], m[2].trim());
  }
  return urls;
}

/**
 * Pick the remote D6 derives the id from: `origin`, else the only remote.
 * Local-path and unparseable remotes are skipped with a warning (never echoing
 * the URL, which may carry credentials).
 */
export function readRemote(git: GitRunner, root: string): RemoteInfo {
  const r = git(["remote", "-v"], root);
  const urls = r.exitCode === 0 ? fetchUrls(r.stdout) : new Map();
  const none: RemoteInfo = {
    exists: urls.size > 0,
    normalized: null,
    source: null,
    warnings: [],
  };
  if (urls.size === 0) return none;

  let name: string;
  let source: "origin" | "remote";
  if (urls.has("origin")) {
    name = "origin";
    source = "origin";
  } else if (urls.size === 1) {
    name = [...urls.keys()][0];
    source = "remote";
  } else {
    const names = [...urls.keys()].sort().join(", ");
    none.warnings.push(
      `several remotes (${names}) and none is named origin; no remote is used for the project id`,
    );
    return none;
  }

  const url = urls.get(name) as string;
  if (isLocalRemote(url)) {
    none.warnings.push(
      `remote "${name}" points at a local path; it is not used for the project id`,
    );
    return none;
  }
  const normalized = normalizeRemoteUrl(url);
  if (normalized === null) {
    none.warnings.push(
      `remote "${name}" has a URL that cannot be normalized; it is not used for the project id`,
    );
    return none;
  }
  return { exists: true, normalized, source, warnings: [] };
}

/** The lexicographically smallest root commit of HEAD, or null (empty repo). */
export function readRootCommit(git: GitRunner, root: string): string | null {
  const r = git(["rev-list", "--max-parents=0", "HEAD"], root);
  if (r.exitCode !== 0) return null;
  const shas = r.stdout
    .split("\n")
    .map((s) => s.trim())
    .filter((s) => /^[0-9a-f]{40,64}$/.test(s))
    .sort();
  return shas[0] ?? null;
}

export const ID_FILE_RELATIVE = join(".sentinal", "project-id");

/**
 * The committed id override: the first non-blank line that is not a `#`
 * comment, trimmed. `undefined` = no file; `""` = a file with no id line.
 */
export function readIdFile(
  readFile: FileReader,
  root: string,
): string | undefined {
  const raw = readFile(join(root, ID_FILE_RELATIVE));
  if (raw === null) return undefined;
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (t !== "" && !t.startsWith("#")) return t;
  }
  return "";
}

/**
 * Whether the USER opted in to trusting committed id files that differ from
 * the remote: `SENTINAL_TRUST_PROJECT_ID_FILE=1|true|yes`, or
 * `trustProjectIdFiles: true` in `SENTINAL_KNOWLEDGE_CONFIG`, else
 * `$SENTINAL_HOME/knowledge.json` (default `~/.sentinal`).
 *
 * ⛔ Never the project's own `.sentinal/knowledge.json`: a clone must not be
 * able to opt itself in.
 */
export function readTrustOptIn(
  env: Env,
  readFile: FileReader,
  homedir: () => string,
): boolean {
  const flag = (env.SENTINAL_TRUST_PROJECT_ID_FILE ?? "").trim().toLowerCase();
  if (flag === "1" || flag === "true" || flag === "yes") return true;

  const explicit = env.SENTINAL_KNOWLEDGE_CONFIG?.trim();
  const home = env.SENTINAL_HOME?.trim() || join(homedir(), ".sentinal");
  const path = explicit || join(home, "knowledge.json");
  const raw = readFile(path);
  if (raw === null) return false;
  try {
    const parsed: unknown = JSON.parse(raw);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      (parsed as { trustProjectIdFiles?: unknown }).trustProjectIdFiles === true
    );
  } catch {
    return false;
  }
}
