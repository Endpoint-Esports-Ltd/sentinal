/**
 * Issue #20 — the coordinator's identity comes from the CALLER, not from the
 * MCP server's environment.
 *
 * On OpenCode 2 every `sentinal mcp-server` is spawned by the shared
 * `opencode serve --service`, so its `ORCA_TERMINAL_HANDLE` belongs to
 * whichever Orca terminal started that service (STALE here), not to the
 * coordinating agent's terminal (ME). Orca resolves the caller from the spawned
 * process's environment, and fences an explicit `--from`/`--terminal` for a
 * handle other than the attested terminal (verified live on 1.4.313). So every
 * `orca_*` tool takes `coordinator_handle` and sets it in the environment of
 * every `orca` it spawns, never as a flag.
 *
 * Fake runner only — never the real `orca`.
 */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { OrcaRunner, OrcaRunnerOptions, OrcaRunOutput } from "./cli.js";
import { registerOrcaTools, type OrcaToolsDeps } from "./mcp-tools.js";

const FIXTURES = join(import.meta.dir, "__fixtures__");
const fixture = (name: string): string =>
  readFileSync(join(FIXTURES, name), "utf8");

const out = (stdout: string, exitCode = 0): OrcaRunOutput => ({
  exitCode,
  stdout,
  stderr: "",
});
const ok = (result: unknown): OrcaRunOutput =>
  out(JSON.stringify({ id: "x", ok: true, result }));

const STALE = "term_service-started-here";
const ME = "term_coordinator-me";
const RUN = "run_f74310f49e3b";
const DISPATCH = "ctx_0f0f0f0f";

interface Call {
  args: string[];
  /** The ORCA_TERMINAL_HANDLE the spawned `orca` would see. */
  handle: string | undefined;
}

/**
 * Answers like Orca would for the handle the spawned process sees: the server
 * env's, overridden by the call's `env` (what the default runner does).
 */
function fakeOrca(serverEnv: Record<string, string | undefined>) {
  const calls: Call[] = [];
  const runner: OrcaRunner = async (args, opts?: OrcaRunnerOptions) => {
    const handle = { ...serverEnv, ...(opts?.env ?? {}) }.ORCA_TERMINAL_HANDLE;
    calls.push({ args, handle });
    const line = args.join(" ");
    const run = (coordinator: string | null) =>
      ok({ run: { id: RUN, coordinator_handle: coordinator } });
    if (line.startsWith("status")) return out(fixture("status-ready.json"));
    if (line.startsWith("account list"))
      return ok({ rateLimits: { claude: { status: "ok" } } });
    if (line.startsWith("orchestration run-current")) return ok({ run: null });
    if (line.startsWith("orchestration run-create")) return run(handle ?? null);
    if (line.startsWith("orchestration run-use")) return run(handle ?? null);
    if (line.startsWith("orchestration run-show")) return run(null);
    if (line.startsWith("orchestration task-create"))
      return out(fixture("task-create.json"));
    if (line.startsWith("orchestration reply"))
      return ok({ message: { id: "msg_reply" } });
    if (line.startsWith("orchestration check") && args.includes("--ack"))
      return ok({});
    if (line.startsWith("orchestration check"))
      return out(fixture("check-wait-timeout.ndjson"));
    if (line.startsWith("orchestration worker-list"))
      return ok({ workers: [] });
    if (line.startsWith("orchestration worker-start"))
      return out(fixture("worker-start-ready.json"));
    if (line.startsWith("orchestration worker-release"))
      return out(fixture("worker-release-external-terminal.json"));
    if (line.startsWith("orchestration worker-show"))
      return out(fixture("worker-show-stop-unknown.json"));
    if (line.startsWith("orchestration worker-abandon")) return ok({});
    if (line.startsWith("worktree rm")) return ok({});
    throw new Error(`unexpected orca call: ${line}`);
  };
  return { runner, calls };
}

type Handler = (
  args: Record<string, unknown>,
) => Promise<{ content: { type: string; text: string }[] }>;

interface Registered {
  schema: Record<string, unknown>;
  handler: Handler;
}

function capture(deps: OrcaToolsDeps) {
  const server = new McpServer({ name: "test", version: "0.0.1" });
  const tools = new Map<string, Registered>();
  server.tool = ((...args: unknown[]) => {
    tools.set(args[0] as string, {
      schema: args[2] as Record<string, unknown>,
      handler: args[3] as Handler,
    });
  }) as typeof server.tool;
  registerOrcaTools(server, deps);
  const call = async (name: string, args: Record<string, unknown>) => {
    const r = await tools.get(name)!.handler(args);
    const text = r.content[0]!.text;
    const m = /```json\n([\s\S]*?)\n```/.exec(text);
    return { text, data: m ? JSON.parse(m[1]!) : undefined };
  };
  return { tools, call };
}

function setup(
  serverEnv: Record<string, string | undefined> = {
    ORCA_TERMINAL_HANDLE: STALE,
  },
) {
  const orca = fakeOrca(serverEnv);
  const { tools, call } = capture({
    runner: orca.runner,
    env: serverEnv,
    guardWorktreeRemoval: async () => ({ ok: true }),
    retryDelayMs: 0,
  });
  return { orca, tools, call };
}

/** Every handle-sensitive call ran as ME, and none passed a caller flag. */
function expectAllAsMe(calls: Call[]) {
  expect(calls.length).toBeGreaterThan(0);
  for (const c of calls) {
    expect({ cmd: c.args.slice(0, 2).join(" "), handle: c.handle }).toEqual({
      cmd: c.args.slice(0, 2).join(" "),
      handle: ME,
    });
    expect(c.args).not.toContain("--from");
    expect(c.args.join(" ")).not.toContain(STALE);
  }
}

const ALL_ORCA_TOOLS = [
  "orca_status",
  "orca_dispatch",
  "orca_start",
  "orca_wait",
  "orca_ack",
  "orca_reply",
  "orca_rebind",
  "orca_stop",
  "orca_abandon",
  "orca_release",
  "orca_remove_worktree",
];

describe("coordinator_handle (issue #20)", () => {
  it("is an optional parameter of every orca_* tool", () => {
    const { tools } = setup();
    expect([...tools.keys()].sort()).toEqual([...ALL_ORCA_TOOLS].sort());
    for (const name of ALL_ORCA_TOOLS) {
      const field = tools.get(name)!.schema.coordinator_handle as
        { isOptional?: () => boolean; description?: string } | undefined;
      expect({ name, has: field !== undefined }).toEqual({ name, has: true });
      expect(field!.isOptional?.()).toBe(true);
      expect(field!.description ?? "").toContain("ORCA_TERMINAL_HANDLE");
    }
  });

  it("orca_status reports the caller's handle and a loud mismatch with the server's", async () => {
    const { call } = setup();
    const r = await call("orca_status", {
      scope: "master",
      agent: "opencode",
      coordinator_handle: ME,
    });
    expect(r.data.detection.terminalHandle).toBe(ME);
    expect(r.data.detection.serverHandle).toBe(STALE);
    expect(r.data.detection.handleMismatch).toBe(true);
    expect(r.text).toContain(STALE);
    expect(r.text).toMatch(/stale/i);
    expect(r.text).toMatch(/OpenCode 2/);
  });

  it("orca_status is available from the caller's handle when the server has none", async () => {
    const { call } = setup({});
    const r = await call("orca_status", {
      scope: "master",
      agent: "opencode",
      coordinator_handle: ME,
    });
    expect(r.data.detection.available).toBe(true);
    expect(r.data.detection.terminalHandle).toBe(ME);
    expect(r.data.detection.handleMismatch).toBe(false);
  });

  it("orca_status reports no mismatch when the handles agree", async () => {
    const { call } = setup({ ORCA_TERMINAL_HANDLE: ME });
    const r = await call("orca_status", {
      scope: "master",
      agent: "opencode",
      coordinator_handle: ME,
    });
    expect(r.data.detection.handleMismatch).toBe(false);
    expect(r.text).not.toMatch(/stale/i);
  });

  it("orca_dispatch creates the Run as the caller, via the env and never --from", async () => {
    const { orca, call } = setup();
    const r = await call("orca_dispatch", {
      objective: "wave 1",
      agent: "opencode",
      coordinator_handle: ME,
      tasks: [{ key: "a", title: "A", spec: "do A", worktree: "current" }],
    });
    expect(r.data.ok).toBe(true);
    expect(r.data.run_id).toBe(RUN);
    expectAllAsMe(orca.calls);
  });

  it("orca_dispatch resumes a Run with run-use as the caller", async () => {
    const { orca, call } = setup();
    const r = await call("orca_dispatch", {
      objective: "wave 2",
      agent: "opencode",
      coordinator_handle: ME,
      run_id: RUN,
      tasks: [{ key: "a", title: "A", spec: "do A", worktree: "current" }],
    });
    expect(r.data.ok).toBe(true);
    expect(orca.calls.some((c) => c.args[1] === "run-use")).toBe(true);
    expectAllAsMe(orca.calls);
  });

  it("orca_start starts the worker as the caller", async () => {
    const { orca, call } = setup();
    await call("orca_start", {
      task_id: "task_x",
      worktree: "current",
      agent: "claude",
      coordinator_handle: ME,
    });
    expect(orca.calls.some((c) => c.args[1] === "worker-start")).toBe(true);
    expectAllAsMe(orca.calls);
  });

  it("orca_wait consumes the Run's mailbox as the caller", async () => {
    const { orca, call } = setup();
    await call("orca_wait", {
      run_id: RUN,
      timeout_ms: 1000,
      coordinator_handle: ME,
    });
    expect(orca.calls.some((c) => c.args[1] === "check")).toBe(true);
    expectAllAsMe(orca.calls);
  });

  it("orca_ack, orca_reply, orca_release, orca_abandon and orca_remove_worktree run as the caller", async () => {
    const { orca, call } = setup();
    await call("orca_ack", {
      delivery_id: "dlv_1",
      run_id: RUN,
      coordinator_handle: ME,
    });
    await call("orca_reply", {
      run_id: RUN,
      message_id: "msg_q",
      body: "B",
      coordinator_handle: ME,
    });
    await call("orca_release", {
      dispatch_id: DISPATCH,
      coordinator_handle: ME,
    });
    await call("orca_abandon", {
      dispatch_id: DISPATCH,
      coordinator_handle: ME,
    });
    await call("orca_remove_worktree", {
      path: "/tmp/not-a-real-orca-worktree",
      coordinator_handle: ME,
    });
    const seen = new Set(orca.calls.map((c) => c.args.slice(0, 2).join(" ")));
    for (const cmd of [
      "orchestration check",
      "orchestration reply",
      "orchestration worker-release",
      "orchestration worker-abandon",
      "worktree rm",
    ]) {
      expect(seen.has(cmd)).toBe(true);
    }
    expectAllAsMe(orca.calls);
  });

  it("orca_rebind binds the Run to the caller, never to the server's handle", async () => {
    const { orca, call } = setup();
    const r = await call("orca_rebind", {
      run_id: RUN,
      coordinator_handle: ME,
    });
    expect(r.data.ok).toBe(true);
    expect(r.data.coordinator).toBe(ME);
    expect(orca.calls.some((c) => c.args[1] === "run-use")).toBe(true);
    expectAllAsMe(orca.calls);
  });

  it("orca_rebind answers already bound when the Run is the caller's", async () => {
    const orca = fakeOrca({ ORCA_TERMINAL_HANDLE: STALE });
    const runner: OrcaRunner = async (args, opts) =>
      args[1] === "run-show"
        ? ok({ run: { id: RUN, coordinator_handle: ME } })
        : orca.runner(args, opts);
    const { call } = capture({
      runner,
      env: { ORCA_TERMINAL_HANDLE: STALE },
    });
    const r = await call("orca_rebind", {
      run_id: RUN,
      coordinator_handle: ME,
    });
    expect(r.data.already_bound).toBe(true);
  });
});

describe("without coordinator_handle (Claude Code, OpenCode 1) — preserved", () => {
  it("passes no env override and no flags: Orca resolves the server's own handle", async () => {
    const { orca, call } = setup({ ORCA_TERMINAL_HANDLE: STALE });
    const seenEnv: Array<OrcaRunnerOptions["env"]> = [];
    const spy: OrcaRunner = async (args, opts) => {
      seenEnv.push(opts?.env);
      return orca.runner(args, opts);
    };
    const { call: call2 } = capture({
      runner: spy,
      env: { ORCA_TERMINAL_HANDLE: STALE },
    });
    const r = await call2("orca_dispatch", {
      objective: "wave 1",
      agent: "opencode",
      tasks: [{ key: "a", title: "A", spec: "do A", worktree: "current" }],
    });
    expect(r.data.ok).toBe(true);
    expect(seenEnv.every((e) => e?.ORCA_TERMINAL_HANDLE === undefined)).toBe(
      true,
    );
    for (const c of orca.calls) {
      expect(c.handle).toBe(STALE);
      expect(c.args).not.toContain("--from");
    }
    const s = await call("orca_status", { scope: "master", agent: "opencode" });
    expect(s.data.detection.terminalHandle).toBe(STALE);
    expect(s.data.detection.handleMismatch).toBe(false);
  });
});

// Follow-up to issue #20: every "Next:" hint a tool prints must carry the
// caller's handle, or an agent copying the hint calls the next tool as the
// MCP server's (stale) terminal — and `orca_rebind` would rebind the Run there.
describe("hints carry coordinator_handle (issue #20 follow-up)", () => {
  const H = `coordinator_handle: "${ME}"`;
  const fenced: OrcaRunOutput = out(
    JSON.stringify({
      id: "x",
      ok: false,
      error: {
        code: "consumer_fenced",
        message: `This caller is not bound to Run ${RUN}`,
      },
    }),
    1,
  );

  function withCheck(
    reply: OrcaRunOutput,
    serverEnv = { ORCA_TERMINAL_HANDLE: STALE },
  ) {
    const orca = fakeOrca(serverEnv);
    const runner: OrcaRunner = async (args, opts) =>
      args[1] === "check" && !args.includes("--ack")
        ? reply
        : orca.runner(args, opts);
    return capture({ runner, env: serverEnv });
  }

  it("orca_wait's fenced hint rebinds as the caller", async () => {
    const { call } = withCheck(fenced);
    const r = await call("orca_wait", {
      run_id: RUN,
      timeout_ms: 1000,
      coordinator_handle: ME,
    });
    expect(r.data.error.code).toBe("consumer_fenced");
    expect(r.text).toContain(`orca_rebind({ run_id: "${RUN}", ${H} })`);
  });

  it("orca_wait fenced WITHOUT a handle says to retry with your own handle before any rebind", async () => {
    const { call } = withCheck(fenced);
    const r = await call("orca_wait", { run_id: RUN, timeout_ms: 1000 });
    expect(r.text).toContain(STALE);
    expect(r.text).toContain("$ORCA_TERMINAL_HANDLE");
    expect(r.text).toMatch(/retry orca_wait with coordinator_handle/i);
    expect(r.text).not.toContain("orca_rebind({ run_id })");
  });

  it("orca_wait's ack hint carries the handle", async () => {
    const { call } = withCheck(out(fixture("check-worker-done.json")));
    const r = await call("orca_wait", {
      run_id: RUN,
      timeout_ms: 1000,
      coordinator_handle: ME,
    });
    expect(r.text).toMatch(
      /orca_ack\([^)]*coordinator_handle: "term_coordinator-me"/,
    );
  });

  it("orca_dispatch's next step carries the handle", async () => {
    const { call } = setup();
    const r = await call("orca_dispatch", {
      objective: "w",
      agent: "opencode",
      coordinator_handle: ME,
      tasks: [{ key: "a", title: "A", spec: "do A", worktree: "current" }],
    });
    expect(r.data.tasks[0].next).toContain(H);
  });

  it("orca_start's next step carries the handle", async () => {
    const { call } = setup();
    const r = await call("orca_start", {
      task_id: "task_x",
      worktree: "current",
      agent: "claude",
      coordinator_handle: ME,
    });
    expect(r.text).toMatch(
      /Next: orca_wait\([^)]*coordinator_handle: "term_coordinator-me"/,
    );
  });

  it("orca_abandon's next step carries the handle", async () => {
    const { call } = setup();
    const r = await call("orca_abandon", {
      dispatch_id: DISPATCH,
      coordinator_handle: ME,
    });
    expect(r.text).toMatch(
      /Next: orca_start\(\{[^}]*coordinator_handle: "term_coordinator-me"/,
    );
  });

  it("without a handle the hints are unchanged (no coordinator_handle)", async () => {
    const { call } = setup({ ORCA_TERMINAL_HANDLE: STALE });
    const r = await call("orca_dispatch", {
      objective: "w",
      agent: "opencode",
      tasks: [{ key: "a", title: "A", spec: "do A", worktree: "current" }],
    });
    expect(r.data.tasks[0].next).not.toContain("coordinator_handle");
  });
});
