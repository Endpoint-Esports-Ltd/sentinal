/**
 * What every `sentinal knowledge` command opens (Phase 6, Task 10): the
 * memory store at `getDbPath()` (or `dbPath` in tests) and a knowledge
 * client whose launch project is the cwd's canonical project. Login tokens
 * near expiry are refreshed first (Deviation 8); a refresh failure is a
 * warning, never an error. `close()` stops the client and closes the store.
 */
import { existsSync, readFileSync } from "node:fs";
import { homedir as osHomedir } from "node:os";
import { MemoryStore } from "../../../memory/store.js";
import { MemoryService } from "../../../memory/service.js";
import type { PortableProjectId } from "../../../project/portable-id.js";
import { canonicalProjectKey } from "../../../sidecar/project-key.js";
import {
  configHome,
  loadClientConfig,
  readProjectSelection,
  type ClientConfig,
  type Env,
  type FileReader,
} from "../../../knowledge/client/config.js";
import type { FetchFn } from "../../../knowledge/client/http.js";
import {
  createKnowledgeClient,
  type KnowledgeClient,
} from "../../../knowledge/client/index.js";
import type { OperatorApi } from "../../../knowledge/client/client-api.js";
import { oidcFor } from "../../../knowledge/client/login-config.js";
import { refreshLogins } from "../../../knowledge/client/login-refresh.js";

export interface CliDeps {
  env: Env;
  cwd: string;
  dbPath?: string;
  readFile?: FileReader;
  homedir?: () => string;
  fetch?: FetchFn;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  portableId?: (projectKey: string, env: Env) => PortableProjectId;
  /** Canonical project of a directory (default `canonicalProjectKey`). */
  projectKey?: (cwd: string) => string;
}

export interface KnowledgeCtx {
  store: MemoryStore;
  client: KnowledgeClient;
  op: OperatorApi | null;
  config: ClientConfig;
  projectKey: string;
  /**
   * The project's `.sentinal/knowledge.json` is invalid or names a forbidden
   * key (D10 hard error). The resolver keeps the project local but stays
   * silent when interactive, so the CLI reports it from here.
   */
  projectConfigError?: string;
  /** `$SENTINAL_HOME`. */
  home: string;
  warnings: string[];
  close(): Promise<void>;
}

export function defaultReadFile(path: string): string | null {
  try {
    return existsSync(path) ? readFileSync(path, "utf-8") : null;
  } catch {
    return null;
  }
}

export async function openKnowledge(d: CliDeps): Promise<KnowledgeCtx> {
  const readFile = d.readFile ?? defaultReadFile;
  const homedir = d.homedir ?? osHomedir;
  const config = loadClientConfig({ env: d.env, readFile, homedir });
  const home = configHome(d.env, homedir);
  const warnings = [...config.errors];
  await refreshLogins({
    names: config.servers.filter((s) => s.login).map((s) => s.name),
    oidc: (name) => oidcFor({ env: d.env, readFile, homedir }, name),
    home,
    fetch: d.fetch as never,
    now: d.now,
    warn: (w) => warnings.push(w),
  });
  const projectKey = (d.projectKey ?? canonicalProjectKey)(d.cwd);
  const store = new MemoryStore(d.dbPath);
  const client = createKnowledgeClient({
    store,
    service: new MemoryService(store),
    env: d.env,
    fetch: d.fetch,
    now: d.now,
    sleep: d.sleep,
    readFile,
    homedir,
    portableId: d.portableId,
    launchProject: projectKey,
  });
  return {
    store,
    client,
    op: client.operator(),
    config,
    projectKey,
    projectConfigError: readProjectSelection(projectKey, readFile).error,
    home,
    warnings,
    async close() {
      client.stop();
      await client.idle();
      store.close();
    },
  };
}
