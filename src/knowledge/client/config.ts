/**
 * Knowledge client configuration (D10 of the master plan, Phase 5).
 *
 * - User config: `SENTINAL_KNOWLEDGE_CONFIG`, else `$SENTINAL_HOME/knowledge.json`
 *   (default `~/.sentinal`). Never the project's own file.
 * - Implicit server `env` from `SENTINAL_KNOWLEDGE_URL` (+ `_TOKEN`,
 *   `_TOKEN_FILE`, `_NAMESPACE`), appended after the configured servers.
 * - `SENTINAL_KNOWLEDGE_MODE`: `local` disables every server; `auto`
 *   (default) uses them; `remote` additionally reports a missing/invalid
 *   configuration as an error.
 * - Project-local `<workspace>/.sentinal/knowledge.json` may ONLY name a
 *   server; `url`/`token*`/`login` there are a hard error, so a cloned repo
 *   can neither redirect memory nor borrow a credential.
 *
 * Never throws; an invalid user config yields no servers plus `errors`.
 * Error messages never contain token values.
 */
import { join } from "node:path";
import { matchOriginGlob } from "../../project/origin-glob.js";
import {
  FORBIDDEN_PROJECT_KEYS,
  KnowledgeConfigSchema,
  ProjectKnowledgeFileSchema,
  isAllowedServerUrl,
  type ServerEntry,
  type VisibilityDefaults,
} from "../protocol/client-config.js";

export type Env = Record<string, string | undefined>;
export type FileReader = (path: string) => string | null;

export interface ServerConfig extends ServerEntry {
  /** The implicit `SENTINAL_KNOWLEDGE_URL` server. */
  implicit?: boolean;
}

export type KnowledgeMode = "auto" | "remote" | "local";

export interface ClientConfig {
  servers: ServerConfig[];
  visibility?: VisibilityDefaults;
  associationTtlMs: number;
  mode: KnowledgeMode;
  errors: string[];
}

export const DEFAULT_ASSOCIATION_TTL_MS = 24 * 60 * 60 * 1000;

export interface LoadConfigDeps {
  env: Env;
  readFile: FileReader;
  homedir: () => string;
}

/** `$SENTINAL_HOME`, else `~/.sentinal`. */
export function configHome(env: Env, homedir: () => string): string {
  return env.SENTINAL_HOME?.trim() || join(homedir(), ".sentinal");
}

function modeOf(env: Env): KnowledgeMode {
  const m = (env.SENTINAL_KNOWLEDGE_MODE ?? "").trim().toLowerCase();
  return m === "local" || m === "remote" ? m : "auto";
}

/** zod issues without input values (a value may be a token). */
function describeIssues(err: {
  issues: ReadonlyArray<{ path: PropertyKey[]; message: string }>;
}): string {
  return err.issues
    .map((i) => `${i.path.map(String).join(".") || "(root)"}: ${i.message}`)
    .join("; ");
}

function implicitServer(env: Env, errors: string[]): ServerConfig | null {
  const raw = env.SENTINAL_KNOWLEDGE_URL?.trim();
  if (!raw) return null;
  const url = raw.replace(/\/+$/, "");
  if (!isAllowedServerUrl(url)) {
    errors.push(
      "SENTINAL_KNOWLEDGE_URL must be https (http only on loopback), without credentials",
    );
    return null;
  }
  const s: ServerConfig = { name: "env", url, discover: true, implicit: true };
  if (env.SENTINAL_KNOWLEDGE_TOKEN?.trim()) {
    s.tokenEnv = "SENTINAL_KNOWLEDGE_TOKEN";
  } else if (env.SENTINAL_KNOWLEDGE_TOKEN_FILE?.trim()) {
    s.tokenFile = env.SENTINAL_KNOWLEDGE_TOKEN_FILE.trim();
  }
  const ns = env.SENTINAL_KNOWLEDGE_NAMESPACE?.trim();
  if (ns) s.defaultNamespace = ns;
  return s;
}

/** Load and validate the user's knowledge configuration. Never throws. */
export function loadClientConfig(deps: LoadConfigDeps): ClientConfig {
  const mode = modeOf(deps.env);
  const errors: string[] = [];
  const out: ClientConfig = {
    servers: [],
    associationTtlMs: DEFAULT_ASSOCIATION_TTL_MS,
    mode,
    errors,
  };
  if (mode === "local") return out;

  const path =
    deps.env.SENTINAL_KNOWLEDGE_CONFIG?.trim() ||
    join(configHome(deps.env, deps.homedir), "knowledge.json");
  let raw: string | null;
  try {
    raw = deps.readFile(path);
  } catch {
    raw = null;
  }
  if (raw !== null) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      errors.push(`${path}: not valid JSON`);
    }
    if (parsed !== undefined) {
      const r = KnowledgeConfigSchema.safeParse(parsed);
      if (r.success) {
        out.servers = r.data.servers.map((s) => ({
          ...s,
          url: s.url.replace(/\/+$/, ""),
        }));
        out.visibility = r.data.visibility;
        if (r.data.associationTtlMs)
          out.associationTtlMs = r.data.associationTtlMs;
      } else {
        errors.push(`${path}: ${describeIssues(r.error)}`);
      }
    }
  }

  const implicit = implicitServer(deps.env, errors);
  if (implicit) {
    if (out.servers.some((s) => s.name === implicit.name)) {
      errors.push(
        'SENTINAL_KNOWLEDGE_URL ignored: a configured server is already named "env"',
      );
    } else {
      out.servers.push(implicit);
    }
  }
  if (mode === "remote" && out.servers.length === 0) {
    errors.push(
      "SENTINAL_KNOWLEDGE_MODE=remote but no knowledge server is configured; memory stays local",
    );
  }
  return out;
}

export interface ProjectSelection {
  server?: string;
  error?: string;
}

/**
 * The project-local `.sentinal/knowledge.json` selection. A file naming any
 * of `url`, `token`, `tokenEnv`, `tokenFile`, `login` is a hard error.
 */
export function readProjectSelection(
  workspace: string,
  readFile: FileReader,
): ProjectSelection {
  const path = join(workspace, ".sentinal", "knowledge.json");
  let raw: string | null;
  try {
    raw = readFile(path);
  } catch {
    raw = null;
  }
  if (raw === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { error: `${path}: not valid JSON` };
  }
  if (typeof parsed === "object" && parsed !== null) {
    const bad = FORBIDDEN_PROJECT_KEYS.filter((k) => k in parsed);
    if (bad.length > 0) {
      return {
        error: `${path} may only name a server; ${bad.join(", ")} is not allowed in a project file (put servers and credentials in your own knowledge.json)`,
      };
    }
  }
  const r = ProjectKnowledgeFileSchema.safeParse(parsed);
  if (!r.success) {
    return { error: `${path}: ${describeIssues(r.error)}` };
  }
  return { server: r.data.server };
}

/** Whether `server.match` covers the project (by id or origin glob). */
export function serverCoversProject(
  server: ServerConfig,
  project: { projectId: string; displayName: string | null },
): boolean {
  const m = server.match;
  if (!m) return false;
  if (m.projectIds?.includes(project.projectId)) return true;
  return (m.origins ?? []).some((g) => matchOriginGlob(g, project.displayName));
}
