// The real knowledge server for the E2E (Phase 8, approved deviation 1):
// `bun src/cli/index.ts knowledge-server migrate|serve|tokens|namespaces|
// projects` as child processes — from source, because the compiled binary
// cannot bare-import the external `@huggingface/transformers` (the server is
// not the artifact under test; the client binary is).
//
// Each server gets its own temp HOME/SENTINAL_HOME (`<root>/server-<db>/`),
// a scrubbed env (gate.ts) and the shared model cache. The process is
// tracked by PID: `stop()` sends SIGTERM, then SIGKILL after 15 s. `start()`
// binds the SAME loopback port every time, so a restarted server keeps the
// URL its clients were configured with (outage scenarios).

import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { assertEnvContained } from "../harness/sandbox.ts";
import {
  assertKnowledgeEnvContained,
  freePort,
  MODEL_ID,
  modelCacheDir,
  scrubKnowledgeEnv,
  waitFor,
} from "./gate.ts";
import { APP_ROLE, type Phase8Db, type Phase8Postgres } from "./pg.ts";

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..");
const CLI_SRC = join(REPO_ROOT, "src", "cli", "index.ts");

type Env = Record<string, string | undefined>;

export interface TokenSpec {
  id: string;
  subject: string;
  scopes: string[];
  namespaces: string[] | "*";
  tenant?: string;
  projects?: string[];
}

export interface CliResult {
  code: number;
  out: string;
  err: string;
}

export interface KnowledgeServer {
  url: string;
  port: number;
  db: Phase8Db;
  env: Env;
  start(): Promise<void>;
  stop(): Promise<void>;
  restart(): Promise<void>;
  running(): boolean;
  /** `tokens create` → the plaintext token (shown once). Restart to load it. */
  createToken(t: TokenSpec): string;
  /** `knowledge-server <args>` as the app role (namespaces/projects/aliases). */
  admin(args: string[]): CliResult;
  /** `admin`, throwing on a non-zero exit. */
  adminOk(args: string[]): string;
  /** `SELECT count(*) FROM observations WHERE <where>` as the superuser. */
  count(where: string, params?: unknown[]): Promise<number>;
  /** Poll `count` until it equals `want` (returns the last count). */
  waitCount(where: string, params: unknown[], want: number): Promise<number>;
  query<T = Record<string, unknown>>(
    q: string,
    params?: unknown[],
  ): Promise<T[]>;
  log(): string;
  dispose(): Promise<void>;
}

export interface ServerOptions {
  pg: Phase8Postgres;
  /** Database name (one per server). */
  db: string;
  /** The test's temp root; the server's home lives under it. */
  root: string;
  /** AUTH (default `tokens`). */
  auth?: string;
  oidc?: { issuer: string; audience: string };
  extraEnv?: Env;
}

export async function createKnowledgeServer(
  o: ServerOptions,
): Promise<KnowledgeServer> {
  const dir = join(o.root, `server-${o.db}`);
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const tokensFile = join(dir, "tokens.json");
  let logText = "";
  const drain = async (stream: ReadableStream<Uint8Array> | null) => {
    if (!stream) return;
    const dec = new TextDecoder();
    for await (const chunk of stream) logText += dec.decode(chunk);
  };
  const db = await o.pg.createDatabase(o.db);
  const port = await freePort();
  const auth = o.auth ?? "tokens";

  const env: Env = {
    ...scrubKnowledgeEnv(process.env),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    CLAUDE_PLUGIN_DATA: "",
    SENTINAL_HOME: join(home, ".sentinal"),
    SENTINAL_NO_AUTO_SETUP: "1",
    SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: db.appUrl,
    SENTINAL_KNOWLEDGE_SERVER_MIGRATE_DATABASE_URL: db.ownerUrl,
    SENTINAL_KNOWLEDGE_SERVER_APP_ROLE: APP_ROLE,
    SENTINAL_KNOWLEDGE_SERVER_PORT: String(port),
    SENTINAL_KNOWLEDGE_SERVER_AUTH: auth,
    SENTINAL_KNOWLEDGE_SERVER_MODEL_CACHE: modelCacheDir(),
    ...(auth.includes("tokens")
      ? { SENTINAL_KNOWLEDGE_SERVER_TOKENS_FILE: tokensFile }
      : {}),
    ...(o.oidc
      ? {
          SENTINAL_KNOWLEDGE_SERVER_OIDC_ISSUER: o.oidc.issuer,
          SENTINAL_KNOWLEDGE_SERVER_OIDC_AUDIENCE: o.oidc.audience,
        }
      : {}),
    ...o.extraEnv,
  };
  const guard = () => {
    assertEnvContained(env, dir);
    assertKnowledgeEnvContained(env, [o.root]);
  };

  const cli = (args: string[], timeout = 90_000): CliResult => {
    guard();
    const r = Bun.spawnSync(["bun", CLI_SRC, "knowledge-server", ...args], {
      cwd: REPO_ROOT,
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
      timeout,
    });
    return {
      code: r.exitCode ?? -1,
      out: r.stdout?.toString() ?? "",
      err: r.stderr?.toString() ?? "",
    };
  };

  const migrated = cli(["migrate"]);
  if (migrated.code !== 0) {
    throw new Error(`knowledge-server migrate failed: ${migrated.err}`);
  }

  let proc: ReturnType<typeof Bun.spawn> | null = null;
  const url = `http://127.0.0.1:${port}`;

  const log = () => logText;

  async function start(): Promise<void> {
    if (proc && proc.exitCode === null) return;
    guard();
    logText += `--- serve start ${new Date().toISOString()}\n`;
    proc = Bun.spawn(["bun", CLI_SRC, "knowledge-server", "serve"], {
      cwd: REPO_ROOT,
      env: env as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
    });
    const p = proc;
    void drain(p.stdout as ReadableStream<Uint8Array>);
    void drain(p.stderr as ReadableStream<Uint8Array>);
    try {
      await waitFor(
        async () => {
          if (p.exitCode !== null) {
            throw new Error(`serve exited with ${p.exitCode}`);
          }
          const r = await fetch(`${url}/readyz`).catch(() => null);
          return r?.status === 200;
        },
        `${url}/readyz`,
        180_000,
        250,
      );
    } catch (e) {
      const detail =
        (await fetch(`${url}/readyz`)
          .then((r) => r.text())
          .catch(() => "")) || "no answer";
      await stop();
      throw new Error(
        `knowledge server did not become ready (${String(e)}; readyz: ${detail}). ` +
          `A first run downloads ${MODEL_ID} into ${modelCacheDir()}. Log tail:\n` +
          log().slice(-2000),
        { cause: e },
      );
    }
  }

  async function stop(): Promise<void> {
    const p = proc;
    proc = null;
    if (!p || p.exitCode !== null) return;
    p.kill("SIGTERM");
    const done = await Promise.race([
      p.exited.then(() => true),
      Bun.sleep(15_000).then(() => false),
    ]);
    if (!done) {
      p.kill("SIGKILL");
      await p.exited;
    }
  }

  const query = <T>(q: string, params: unknown[] = []) =>
    o.pg.query<T>(o.db, q, params);
  const count = async (where: string, params: unknown[] = []) => {
    const rows = await query<{ n: string | number }>(
      `SELECT count(*) AS n FROM observations WHERE ${where}`,
      params,
    );
    return Number(rows[0]?.n ?? 0);
  };

  const admin = (args: string[]) => cli(args);

  return {
    url,
    port,
    db,
    env,
    start,
    stop,
    async restart() {
      await stop();
      await start();
    },
    running: () => proc !== null && proc.exitCode === null,
    createToken(t) {
      const args = [
        "tokens",
        "create",
        "--file",
        tokensFile,
        "--id",
        t.id,
        "--subject",
        t.subject,
        "--tenant",
        t.tenant ?? "default",
      ];
      for (const s of t.scopes) args.push("--scope", s);
      for (const n of t.namespaces === "*" ? ["*"] : t.namespaces) {
        args.push("--namespace", n);
      }
      for (const p of t.projects ?? []) args.push("--project", p);
      const r = cli(args);
      const token = r.out.trim().split("\n")[0] ?? "";
      if (r.code !== 0 || !token) {
        throw new Error(`tokens create ${t.id} failed: ${r.err}`);
      }
      return token;
    },
    admin,
    adminOk(args) {
      const r = admin(args);
      if (r.code !== 0) {
        throw new Error(
          `knowledge-server ${args.join(" ")} failed (${r.code}): ${r.err}${r.out}`,
        );
      }
      return r.out;
    },
    count,
    async waitCount(where, params, want) {
      let last = -1;
      await waitFor(
        async () => (last = await count(where, params)) === want,
        `observations count ${want} where ${where}`,
        30_000,
        250,
      ).catch(() => {});
      return last;
    },
    query,
    log,
    async dispose() {
      await stop();
    },
  };
}
