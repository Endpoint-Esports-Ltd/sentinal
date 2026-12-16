// OpenCode 2 E2E harness (Task 10 of docs/plans/2026-12-15-opencode-2-support.md).
//
// A REAL `@opencode/cli@2.x` server in a Sentinal sandbox (./sandbox.ts) with
// a local fake OpenAI-compatible model — no credentials, no hosted model.
// Spike facts (docs/plans/2026-12-15-opencode-2-support-spike.md, "Harness
// notes"): the fake provider goes in the GLOBAL sandbox config (else a hosted
// free model is used); `opencode serve`; API under /api/* with basic auth
// `opencode:$OPENCODE_PASSWORD`; `GET /api/plugin` lists plugins after setup.
// The CLI is cached per version under the OS temp dir (never ~/.opencode);
// npm uses its own cache and an empty userconfig (never ~/.npmrc or ~/.npm).

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  appendFileSync,
  symlinkSync,
  chmodSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertEnvContained, type Sandbox } from "./sandbox.ts";
import { MIN_OPENCODE_V2 } from "../../../src/cli/commands/opencode-version.ts";

/** Defaults to the oldest supported 2.x — only the latest 2.x is supported. */
export const OPENCODE_V2_VERSION =
  process.env.OPENCODE_V2_VERSION ?? MIN_OPENCODE_V2;

// ── CLI install (cached) ─────────────────────────────────────────────────────

export interface InstallOutcome {
  /** Absolute path of the `opencode` bin, or null when unavailable. */
  bin: string | null;
  /** Why the install failed (npm missing, offline, …). */
  reason?: string;
}

/** Install `@opencode/cli@<version>` into a cached prefix. Never throws. */
export function ensureOpenCodeV2(
  version = OPENCODE_V2_VERSION,
): InstallOutcome {
  const prefix = join(tmpdir(), "sentinal-e2e-opencode-v2", version);
  const bin = join(prefix, "node_modules", ".bin", "opencode");
  if (existsSync(bin) && versionOf(bin) === version) return { bin };
  const npm = Bun.which("npm");
  if (!npm) return { bin: null, reason: "npm not found on PATH" };
  mkdirSync(prefix, { recursive: true });
  const userconfig = join(prefix, ".npmrc-empty");
  writeFileSync(userconfig, "");
  const r = Bun.spawnSync(
    [
      npm,
      "install",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      "--registry",
      "https://registry.npmjs.org/",
      `@opencode/cli@${version}`,
    ],
    {
      env: {
        ...process.env,
        npm_config_cache: join(prefix, ".npm-cache"),
        npm_config_userconfig: userconfig,
      } as Record<string, string>,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 600_000,
    },
  );
  if (r.exitCode !== 0 || !existsSync(bin)) {
    const err = (r.stderr?.toString() ?? "").trim().split("\n").slice(-3);
    return {
      bin: null,
      reason: `npm install @opencode/cli@${version} failed (exit ${r.exitCode}): ${err.join(" | ")}`,
    };
  }
  const got = versionOf(bin);
  if (got !== version)
    return { bin: null, reason: `installed opencode reports ${got}` };
  return { bin };
}

function versionOf(bin: string): string | null {
  const r = Bun.spawnSync([bin, "--version"], {
    stdout: "pipe",
    stderr: "pipe",
    timeout: 30_000,
  });
  return /\d+\.\d+\.\d+/.exec(r.stdout?.toString() ?? "")?.[0] ?? null;
}

// ── Fake OpenAI-compatible model ─────────────────────────────────────────────

export interface ChatMessage {
  role: string;
  content?: unknown;
  tool_calls?: unknown[];
}
export interface ChatRequest {
  messages?: ChatMessage[];
  tools?: { function?: { name?: string } }[];
  stream?: boolean;
}
export interface Decision {
  text?: string;
  tool?: { name: string; args: Record<string, unknown> };
}
export interface RecordedRequest {
  id: number;
  body: ChatRequest;
  decision: Decision;
}

export function textOf(m: ChatMessage | undefined): string {
  if (!m) return "";
  if (typeof m.content === "string") return m.content;
  if (Array.isArray(m.content))
    return m.content
      .map((p) => (p as { text?: string })?.text ?? "")
      .join("\n");
  return "";
}

export interface FakeModel {
  port: number;
  requests: RecordedRequest[];
  stop(): void;
}

/**
 * A scripted chat server. `decide` picks a reply per request; every request
 * body is recorded (in memory and as JSONL in `logFile`).
 */
export function startFakeModel(
  decide: (body: ChatRequest) => Decision,
  logFile: string,
): FakeModel {
  const requests: RecordedRequest[] = [];
  let n = 0;
  const sse = (o: unknown) => `data: ${JSON.stringify(o)}\n\n`;
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.endsWith("/models"))
        return Response.json({
          object: "list",
          data: [{ id: "probe", object: "model" }],
        });
      if (!url.pathname.endsWith("/chat/completions"))
        return new Response("not found", { status: 404 });
      let body: ChatRequest = {};
      try {
        body = JSON.parse(await req.text()) as ChatRequest;
      } catch {
        /* recorded as {} */
      }
      const id = ++n;
      let decision: Decision;
      try {
        decision = decide(body);
      } catch (e) {
        decision = { text: `fake-model error: ${String(e)}` };
      }
      requests.push({ id, body, decision });
      appendFileSync(logFile, JSON.stringify({ id, body, decision }) + "\n");
      const created = Math.floor(Date.now() / 1000);
      const base = {
        id: `chatcmpl-${id}`,
        object: "chat.completion.chunk",
        created,
        model: "probe",
      };
      const usage = {
        prompt_tokens: 9,
        completion_tokens: 1,
        total_tokens: 10,
      };
      const call = decision.tool && {
        id: `call_${id}`,
        type: "function",
        function: {
          name: decision.tool.name,
          arguments: JSON.stringify(decision.tool.args),
        },
      };
      if (body.stream === false) {
        const message = call
          ? { role: "assistant", content: null, tool_calls: [call] }
          : { role: "assistant", content: decision.text ?? "" };
        return Response.json({
          id: base.id,
          object: "chat.completion",
          created,
          model: "probe",
          choices: [
            { index: 0, message, finish_reason: call ? "tool_calls" : "stop" },
          ],
          usage,
        });
      }
      const chunk = (delta: unknown, finish: string | null) =>
        sse({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
      let out = chunk({ role: "assistant" }, null);
      if (call) {
        out += chunk({ tool_calls: [{ index: 0, ...call }] }, null);
        out += chunk({}, "tool_calls");
      } else {
        out += chunk({ content: decision.text ?? "" }, null);
        out += chunk({}, "stop");
      }
      out += sse({ ...base, choices: [], usage });
      out += "data: [DONE]\n\n";
      return new Response(out, {
        headers: { "content-type": "text/event-stream" },
      });
    },
  });
  return {
    port: server.port ?? 0,
    requests,
    stop: () => void server.stop(true),
  };
}

// ── Sandbox config ───────────────────────────────────────────────────────────

/** `$HOME/bin` with `opencode` → the cached CLI. */
export function linkOpenCodeBin(sb: Sandbox, opencodeBin: string): string {
  const binDir = join(sb.home, "bin");
  mkdirSync(binDir, { recursive: true });
  const link = join(binDir, "opencode");
  if (!existsSync(link)) symlinkSync(opencodeBin, link);
  return binDir;
}

/**
 * `$SENTINAL_HOME/bin/sentinal` → the harness binary, so the installer writes
 * an in-sandbox MCP command and the plugin auto-starts the SANDBOX sidecar.
 */
export function linkSentinalBin(sb: Sandbox): string {
  const dir = join(sb.home, ".sentinal", "bin");
  mkdirSync(dir, { recursive: true });
  const target = join(dir, "sentinal");
  if (existsSync(target)) return target;
  if (sb.binaryPath.endsWith(".ts")) {
    writeFileSync(target, `#!/bin/sh\nexec bun "${sb.binaryPath}" "$@"\n`);
    chmodSync(target, 0o755);
  } else symlinkSync(sb.binaryPath, target);
  return target;
}

/** MCP servers the shipped config adds that would reach the network. */
const NETWORK_MCP = ["context7", "web-search", "grep-mcp", "web-fetch"];

/**
 * Patch the INSTALLED global config: drop network MCP servers and add the
 * V2-native fake provider + default model (spike harness note). Everything
 * else (plugin entry, permission, agent, sentinal MCP, lsp) stays as shipped.
 */
export function configureFakeProvider(sb: Sandbox, port: number): string {
  const file = join(sb.home, ".config", "opencode", "opencode.json");
  const cfg = JSON.parse(readFileSync(file, "utf-8")) as Record<
    string,
    unknown
  >;
  const mcp = (cfg.mcp ?? {}) as Record<string, unknown>;
  for (const name of NETWORK_MCP) delete mcp[name];
  cfg.model = "fake/probe";
  cfg.providers = {
    fake: {
      name: "Fake",
      package: "@opencode/ai/providers/openai-compatible",
      settings: { baseURL: `http://127.0.0.1:${port}/v1`, apiKey: "fake" },
      models: {
        probe: {
          name: "Probe",
          capabilities: { tools: true },
          limit: { context: 200000, output: 8000 },
        },
      },
    },
  };
  writeFileSync(file, JSON.stringify(cfg, null, 2));
  return file;
}

// ── Server ───────────────────────────────────────────────────────────────────

/** A minimal env (no inherited OPENCODE* vars) kept inside the sandbox. */
export function serverEnv(
  sb: Sandbox,
  binDir: string,
  password: string,
): Record<string, string> {
  const h = sb.home;
  const env: Record<string, string> = {
    HOME: h,
    XDG_CONFIG_HOME: join(h, ".config"),
    XDG_DATA_HOME: join(h, ".local", "share"),
    XDG_STATE_HOME: join(h, ".local", "state"),
    XDG_CACHE_HOME: join(h, ".cache"),
    CLAUDE_CONFIG_DIR: join(h, ".claude"),
    SENTINAL_HOME: join(h, ".sentinal"),
    SENTINAL_NO_AUTO_SETUP: "1",
    SENTINAL_E2E_SANDBOX_ID: sb.id,
    OPENCODE_PASSWORD: password,
    PATH: `${binDir}:${join(h, ".sentinal", "bin")}:/usr/bin:/bin:/usr/sbin:/sbin`,
    TERM: "xterm-256color",
  };
  assertEnvContained(env, h);
  return env;
}

export interface V2Server {
  url: string;
  pid: number;
  api<T = unknown>(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: T | null }>;
  stop(): Promise<void>;
}

export async function startServer(
  opencodeBin: string,
  env: Record<string, string>,
  cwd: string,
  logFile: string,
): Promise<V2Server> {
  const port = 20000 + Math.floor(Math.random() * 30000);
  const proc = Bun.spawn([opencodeBin, "serve", "--port", String(port)], {
    env,
    cwd,
    stdout: Bun.file(logFile),
    stderr: "pipe",
  });
  const url = `http://127.0.0.1:${port}`;
  const auth = `Basic ${btoa(`opencode:${env.OPENCODE_PASSWORD}`)}`;
  async function api<T>(method: string, path: string, body?: unknown) {
    const res = await fetch(url + path, {
      method,
      headers: { authorization: auth, "content-type": "application/json" },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const raw = await res.text();
    let json: T | null = null;
    try {
      json = raw ? (JSON.parse(raw) as T) : null;
    } catch {
      /* not JSON */
    }
    return { status: res.status, json };
  }
  const deadline = Date.now() + 60_000;
  for (;;) {
    try {
      if ((await api("GET", "/api/plugin")).status === 200) break;
    } catch {
      /* not listening yet */
    }
    if (proc.exitCode !== null || Date.now() > deadline) {
      proc.kill("SIGKILL");
      const err = await new Response(proc.stderr).text().catch(() => "");
      throw new Error(`opencode serve did not start: ${err.slice(-500)}`);
    }
    await Bun.sleep(300);
  }
  return {
    url,
    pid: proc.pid,
    api,
    async stop() {
      proc.kill("SIGTERM");
      const t = setTimeout(() => proc.kill("SIGKILL"), 5000);
      await proc.exited;
      clearTimeout(t);
    },
  };
}

/** `?location[directory]=<dir>` (deepObject, per the OpenAPI spec). */
export function locationQuery(dir: string): string {
  return `location%5Bdirectory%5D=${encodeURIComponent(dir)}`;
}

/** Poll `cond` until true or the deadline; returns the final value. */
export async function waitFor(
  cond: () => boolean | Promise<boolean>,
  timeoutMs: number,
  stepMs = 500,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await cond()) return true;
    if (Date.now() > deadline) return false;
    await Bun.sleep(stepMs);
  }
}
