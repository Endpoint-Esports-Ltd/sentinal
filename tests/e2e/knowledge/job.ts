// One ephemeral agent job for the knowledge E2E (Phase 8): an isolated
// sandbox (tests/e2e/harness/sandbox.ts — fresh HOME and SENTINAL_HOME) plus
// a checkout of a git origin at a chosen path, driven only through the
// compiled `dist/sentinal`:
//
// - `tool()`   — MCP tools via `sentinal mcp-server` (which autostarts the
//                job's own sidecar with the job's env);
// - `hook()`   — Claude Code hooks via `sentinal hook <scope> <name>`;
// - `cli()`    — `sentinal <args>` (e.g. `knowledge flush`).
//
// The inherited env is scrubbed (gate.ts) before the job's knowledge
// settings are applied, so a developer's own SENTINAL_KNOWLEDGE_* can never
// reach a test job. `kill9()` SIGKILLs the job's MCP server and sidecar (no
// session-end, no shutdown flush) — the killed-job scenario.

import { Database } from "bun:sqlite";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  assertEnvContained,
  createSandbox,
  type Sandbox,
} from "../harness/sandbox.ts";
import { JobMcp } from "./mcp.ts";
import {
  assertKnowledgeEnvContained,
  scrubKnowledgeEnv,
  waitFor,
} from "./gate.ts";

type Env = Record<string, string | undefined>;

export interface JobOptions {
  /** The test's temp root (outbox dirs and configs may live under it). */
  root: string;
  name: string;
  /** git `origin` URL of the checkout (never fetched). */
  origin: string;
  /** Where the checkout lives (created). */
  clone: string;
  /** Knowledge settings (SENTINAL_KNOWLEDGE_*), applied after scrubbing. */
  env?: Env;
  /** Written to `$SENTINAL_HOME/knowledge.json` when given. */
  knowledgeJson?: unknown;
}

export interface RunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface Job {
  name: string;
  sb: Sandbox;
  home: string;
  sentinalHome: string;
  clone: string;
  env: Env;
  /** Call an MCP tool; returns its text (throws on an MCP error result). */
  tool(name: string, args: Record<string, unknown>): Promise<string>;
  /** Start the MCP server and wait for the job's sidecar to answer. */
  startSidecar(): Promise<void>;
  hook(
    scope: "shared" | "claude",
    name: string,
    payload?: Record<string, unknown>,
  ): Promise<RunResult>;
  /**
   * `sentinal <args>`. Async on purpose: a spawnSync would block this
   * process's event loop, and with it the in-process fault proxy and IdP.
   */
  cli(
    args: string[],
    opts?: { cwd?: string; timeoutMs?: number },
  ): Promise<RunResult>;
  /** Titles in the job's own local memory.db. */
  /** Whether the job's own local memory.db exists (makes `localTitles` meaningful). */
  hasLocalDb(): boolean;
  localTitles(): string[];
  /** Re-check the job env (homes contained, knowledge URLs loopback) before a custom spawn. */
  guard(): void;
  /** Notifications in the job's own local memory.db. */
  localNotifications(): Array<{ source: string | null; title: string }>;
  writeKnowledgeJson(cfg: unknown): void;
  setEnv(env: Env): Promise<void>;
  kill9(): Promise<void>;
  end(): Promise<void>;
}

function git(cwd: string, env: Env, ...args: string[]) {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: env as Record<string, string>,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr?.toString()}`);
  }
}

/** `ps` says `pid` runs a sentinal sidecar (never trust a pidfile alone). */
function isSentinalSidecar(pid: number): boolean {
  const r = Bun.spawnSync(["ps", "-o", "command=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  const cmd = r.stdout?.toString() ?? "";
  return /sentinal/.test(cmd) && /sidecar/.test(cmd);
}

export function createJob(o: JobOptions): Job {
  const sb = createSandbox();
  // Replace the inherited env in place (sb.run and cleanup read sb.env).
  const scrubbed = scrubKnowledgeEnv(sb.env);
  for (const k of Object.keys(sb.env)) {
    if (!(k in scrubbed)) delete sb.env[k];
  }
  Object.assign(sb.env, o.env ?? {});
  const env = sb.env as Env;
  const sentinalHome = env.SENTINAL_HOME!;
  mkdirSync(sentinalHome, { recursive: true });
  const guard = () => {
    assertEnvContained(env, sb.home);
    assertKnowledgeEnvContained(env, [o.root, sb.home]);
  };
  guard();

  mkdirSync(o.clone, { recursive: true });
  const clone = realpathSync(o.clone);
  if (!existsSync(join(clone, ".git"))) {
    git(clone, env, "init", "-q", "-b", "main");
    git(clone, env, "remote", "add", "origin", o.origin);
  }

  const writeKnowledgeJson = (cfg: unknown) =>
    writeFileSync(
      join(sentinalHome, "knowledge.json"),
      JSON.stringify(cfg, null, 2),
    );
  if (o.knowledgeJson !== undefined) writeKnowledgeJson(o.knowledgeJson);

  const entry = sb.binaryPath.endsWith(".ts")
    ? ["bun", sb.binaryPath]
    : [sb.binaryPath];
  const session = `e2e-${o.name}-${randomUUID().slice(0, 8)}`;
  let mcp: JobMcp | null = null;

  const run = async (
    args: string[],
    opts: { cwd?: string; stdin?: string; timeoutMs?: number } = {},
  ): Promise<RunResult> => {
    guard();
    const p = Bun.spawn([...entry, ...args], {
      cwd: opts.cwd ?? clone,
      env: env as Record<string, string>,
      stdin: opts.stdin ? Buffer.from(opts.stdin) : "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(
      () => p.kill("SIGKILL"),
      opts.timeoutMs ?? 120_000,
    );
    const [stdout, stderr] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    await p.exited;
    clearTimeout(timer);
    return { exitCode: p.exitCode ?? -1, stdout, stderr };
  };

  async function connect(): Promise<JobMcp> {
    if (mcp) return mcp;
    guard();
    const c = new JobMcp(entry, env, clone);
    await c.connect();
    mcp = c;
    return c;
  }

  async function sidecarHealthy(): Promise<boolean> {
    const sock = join(sentinalHome, "sidecar.sock");
    if (!existsSync(sock)) return false;
    const r = await fetch("http://localhost/health", { unix: sock }).catch(
      () => null,
    );
    return r?.ok === true;
  }

  const pidOf = (file: string): number | null => {
    try {
      const n = Number(readFileSync(join(sentinalHome, file), "utf8").trim());
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  };

  const openDb = () => {
    const file = join(sentinalHome, "memory.db");
    return existsSync(file) ? new Database(file, { readonly: true }) : null;
  };

  const job: Job = {
    name: o.name,
    sb,
    home: sb.home,
    sentinalHome,
    clone,
    env,
    async tool(name, args) {
      const c = await connect();
      const r = await c.call(name, args);
      if (r.isError) throw new Error(`${name} failed: ${r.text}`);
      return r.text;
    },
    async startSidecar() {
      await job.tool("memory_stats", {});
      await waitFor(sidecarHealthy, `${o.name}'s sidecar`, 30_000);
    },
    hook(scope, name, payload = {}) {
      return run(["hook", scope, name], {
        stdin: JSON.stringify({
          session_id: session,
          transcript_path: "",
          cwd: clone,
          permission_mode: "default",
          ...payload,
        }),
      });
    },
    cli: (args, opts = {}) => run(args, opts),
    hasLocalDb: () => existsSync(join(sentinalHome, "memory.db")),
    guard,
    localTitles() {
      const db = openDb();
      if (!db) return [];
      try {
        return (
          db.prepare("SELECT title FROM observations").all() as Array<{
            title: string;
          }>
        ).map((r) => r.title);
      } catch {
        return [];
      } finally {
        db.close();
      }
    },
    localNotifications() {
      const db = openDb();
      if (!db) return [];
      try {
        return db
          .prepare("SELECT source, title FROM notifications")
          .all() as Array<{ source: string | null; title: string }>;
      } catch {
        return [];
      } finally {
        db.close();
      }
    },
    writeKnowledgeJson,
    async setEnv(next) {
      // A changed env only reaches NEW processes: stop the MCP server and
      // the sidecar so the next call starts them again with it.
      await mcp?.close();
      mcp = null;
      await run(["sidecar", "stop"], { timeoutMs: 30_000 });
      await waitFor(async () => !(await sidecarHealthy()), "sidecar stop");
      for (const [k, v] of Object.entries(next)) {
        if (v === undefined) delete env[k];
        else env[k] = v;
      }
      guard();
    },
    async kill9() {
      // The MCP server is our own child; the sidecar pid comes from a file,
      // so confirm it is still a sentinal sidecar before signalling it (a
      // recycled pid must never be killed).
      const sidecarPid = pidOf("sidecar.pid");
      const pids = [
        mcp?.pid ?? null,
        sidecarPid !== null && isSentinalSidecar(sidecarPid)
          ? sidecarPid
          : null,
      ].filter((p): p is number => p !== null);
      for (const pid of pids) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
      await waitFor(async () => !(await sidecarHealthy()), "killed sidecar");
      mcp = null; // its transport is dead; never close it gracefully
    },
    async end() {
      await mcp?.close();
      mcp = null;
      sb.cleanup();
    },
  };
  return job;
}
