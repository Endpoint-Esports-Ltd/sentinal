// OPT-IN E2E — Sentinal's V2 instruction entries reach OpenCode 2's built-in Claude Agent provider
// (Truth 5 of docs/plans/2026-12-16-opencode-v2-instruction-entries.md). Uses the developer's REAL
// Claude Code login and costs ~3 small haiku requests, so it is NOT in the package.json `e2e`
// script and skips (one skipped test naming the reason) unless:
//
//   SENTINAL_E2E_CLAUDE_AGENT=1 [SENTINAL_E2E_CLAUDE_BIN=<claude ≥ 2.1.345>] \
//     bun test ./tests/e2e/opencode-v2-claude-agent.e2e.ts      (after `bun run build:cli`)
//
// It also skips when `claude` is missing, older than 2.1.345 (MIN_CLAUDE_CODE; 2.1.287 fails "did not report its version"), or
// `claude auth status` says it is not logged in. A private Claude Code that leaves the global one
// alone: `npm install --prefix "$TMPDIR/opencode/cc348" @anthropic-ai/claude-code@2.1.348`, then
// SENTINAL_E2E_CLAUDE_BIN="$TMPDIR/opencode/cc348/node_modules/.bin/claude".
//
// Same tricks as tests/e2e/claude-agent-probe.e2e.ts (spike): OpenCode runs in a sandbox HOME and
// only `claude` gets the real HOME, through a wrapper that unsets CLAUDE_CONFIG_DIR and tees its
// stdin/stdout to <sandbox>/claude-wrapper.log.{stdin,stdout}; `opencode auth login claude-agent
// --server`; wait for `claude-agent/haiku` in /api/model before prompting (else OpenCode silently
// falls back to `opencode/*-free`). Claude Code writes transcripts to the REAL
// ~/.claude/projects/<cwd>; afterAll deletes only the new `*sentinal-e2e*` folders.

import { MIN_CLAUDE_CODE } from "../../src/cli/commands/opencode-version.ts";
import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  existsSync,
  readdirSync,
  rmSync,
} from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import {
  createSandbox,
  snapshotRealDirs,
  assertNoRealEscape,
  type Sandbox,
} from "./harness/sandbox.ts";
import {
  ensureOpenCodeV2,
  linkOpenCodeBin,
  linkSentinalBin,
  locationQuery,
  serverEnv,
  startServer,
  waitFor,
  type V2Server,
} from "./harness/opencode-v2.ts";

const MODEL = "haiku";
const MIN_CLAUDE = MIN_CLAUDE_CODE.split(".").map(Number);
const SETUP_TIMEOUT = 900_000;
const TIMEOUT = 240_000;
const PLAN_SLUG = "2026-12-16-e2e-claude-agent";

/** Why this run must skip, or null. Never throws. */
function skipReason(): {
  reason: string | null;
  claude: string;
  opencode: string;
} {
  const none = { claude: "", opencode: "" };
  if (process.env.SENTINAL_E2E_CLAUDE_AGENT !== "1")
    return { reason: "opt-in: set SENTINAL_E2E_CLAUDE_AGENT=1", ...none };
  const claude =
    process.env.SENTINAL_E2E_CLAUDE_BIN ?? Bun.which("claude") ?? "";
  if (!claude || !existsSync(claude))
    return { reason: `claude not found (${claude || "not on PATH"})`, ...none };
  const realEnv = { ...process.env, HOME: homedir() } as Record<string, string>;
  delete realEnv.CLAUDE_CONFIG_DIR;
  const v = Bun.spawnSync([claude, "--version"], {
    env: realEnv,
    stdout: "pipe",
  });
  const m = /(\d+)\.(\d+)\.(\d+)/.exec(v.stdout?.toString() ?? "");
  const got = m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
  const asNum = (x: readonly number[]) => x[0]! * 1e6 + x[1]! * 1e3 + x[2]!;
  if (!got || asNum(got) < asNum(MIN_CLAUDE))
    return {
      reason: `Claude Code >= ${MIN_CLAUDE.join(".")} required (got ${m?.[0] ?? "none"})`,
      ...none,
    };
  const auth = Bun.spawnSync([claude, "auth", "status"], {
    env: realEnv,
    stdout: "pipe",
    stderr: "pipe",
  });
  let loggedIn = false;
  try {
    loggedIn =
      (JSON.parse(auth.stdout?.toString() ?? "") as { loggedIn?: boolean })
        .loggedIn === true;
  } catch {
    /* not JSON: treated as not logged in */
  }
  if (!loggedIn)
    return {
      reason: "Claude Code is not logged in (claude auth status)",
      ...none,
    };
  const cli = ensureOpenCodeV2();
  if (!cli.bin) return { reason: cli.reason ?? "no OpenCode 2 CLI", ...none };
  return { reason: null, claude, opencode: cli.bin };
}

const pre = skipReason();
const SKIP = pre.reason !== null;
const SKIP_REASON = pre.reason ?? "";
if (SKIP)
  console.warn(`[opencode-v2-claude-agent.e2e] SKIPPED: ${SKIP_REASON}`);

type Json = Record<string, any>;
const PROMPT = (tag: string) =>
  `${tag}: do not use any tools; reply with the single word OK.`;

function planText(done: boolean): string {
  return [
    "# E2E Claude Agent Plan",
    "",
    "Status: IN_PROGRESS",
    "Type: Feature",
    "Approved: Yes",
    "",
    "## Progress Tracking",
    "",
    `- [${done ? "x" : " "}] Task 1: First`,
    "- [ ] Task 2: Second",
    "",
  ].join("\n");
}

describe("OpenCode 2 + Claude Agent — instruction entries (opt-in)", () => {
  const projectsDir = join(homedir(), ".claude", "projects");
  const listProjects = () =>
    existsSync(projectsDir)
      ? new Set(readdirSync(projectsDir))
      : new Set<string>();
  let projectsBefore = new Set<string>();
  let realBefore: Record<string, string> = {};
  let sb: Sandbox | null = null;
  let srv: V2Server | null = null;
  let work = "";
  let planPath = "";
  let wlog = "";
  let sessionID = "";

  /** Every JSON line claude received on stdin, grouped per spawn. */
  const claudeInput = (): Json[][] =>
    existsSync(`${wlog}.stdin`)
      ? readFileSync(`${wlog}.stdin`, "utf-8")
          .split(/=== spawn .*\n/)
          .filter(Boolean)
          .map((s) =>
            s
              .trim()
              .split("\n")
              .flatMap((l) => {
                try {
                  return [JSON.parse(l) as Json];
                } catch {
                  return [];
                }
              }),
          )
      : [];
  /** Claude Code `result` lines (one per completed claude turn). */
  const results = (): Json[] =>
    existsSync(`${wlog}.stdout`)
      ? readFileSync(`${wlog}.stdout`, "utf-8")
          .split("\n")
          .flatMap((l) => {
            try {
              const j = JSON.parse(l) as Json;
              return j.type === "result" ? [j] : [];
            } catch {
              return [];
            }
          })
      : [];
  /** Text of a stream-json user message (string, or text parts joined). */
  const userContent = (j: Json): string => {
    const c = j.message?.content;
    if (typeof c === "string") return c;
    return Array.isArray(c)
      ? c
          .map((p: Json) => (typeof p?.text === "string" ? p.text : ""))
          .join("\n")
      : "";
  };
  /** The spawn whose user messages carry `tag` (title generation spawns separately). */
  const spawnWith = (tag: string) =>
    claudeInput().find((s) =>
      s.some((j) => j.type === "user" && userContent(j).includes(tag)),
    );

  async function turn(tag: string): Promise<void> {
    const r = await srv!.api("POST", `/api/session/${sessionID}/prompt`, {
      text: PROMPT(tag),
    });
    if (r.status >= 400)
      throw new Error(`prompt ${r.status} ${JSON.stringify(r.json)}`);
    await Bun.sleep(1500);
    await srv!.api("POST", `/api/experimental/session/${sessionID}/wait`, {});
    // Settled: the session waited out and Claude Code's result count is stable for 3 s.
    let last = -1;
    await waitFor(
      async () => {
        await srv!.api(
          "POST",
          `/api/experimental/session/${sessionID}/wait`,
          {},
        );
        const n = results().length;
        const stable = n === last;
        last = n;
        return stable && n > 0;
      },
      120_000,
      3000,
    );
  }

  beforeAll(async () => {
    if (SKIP) return;
    projectsBefore = listProjects();
    realBefore = snapshotRealDirs();
    sb = createSandbox();
    for (const k of Object.keys(sb.env))
      if (k.startsWith("OPENCODE")) delete sb.env[k];
    linkSentinalBin(sb);
    const binDir = linkOpenCodeBin(sb, pre.opencode);
    sb.env.PATH = `${binDir}:${sb.env.PATH ?? ""}`;
    const inst = sb.install("opencode");
    if (inst.exitCode !== 0)
      throw new Error(`install failed: ${inst.stdout}${inst.stderr}`);

    // Claude Agent only — no network MCP servers.
    const cfgFile = join(sb.home, ".config", "opencode", "opencode.json");
    const cfg = JSON.parse(readFileSync(cfgFile, "utf-8")) as Json;
    for (const n of Object.keys(cfg.mcp ?? {}))
      if (n !== "sentinal") delete cfg.mcp[n];
    cfg.model = `claude-agent/${MODEL}`;
    writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));

    const dir = join(sb.home, "project");
    mkdirSync(join(dir, "docs", "plans"), { recursive: true });
    writeFileSync(join(dir, "README.md"), "e2e\n");
    writeFileSync(
      join(dir, "docs", "plans", `${PLAN_SLUG}.md`),
      planText(false),
    );
    const git = (...a: string[]) =>
      Bun.spawnSync(
        ["git", "-c", "user.name=e2e", "-c", "user.email=e2e@x", ...a],
        {
          cwd: dir,
          env: sb!.env as Record<string, string>,
        },
      );
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "seed");
    work = realpathSync(dir);
    planPath = join(work, "docs", "plans", `${PLAN_SLUG}.md`);

    const env = serverEnv(sb, binDir, `e2e-${sb.id}`);
    const wrapper = join(sb.home, "bin", "claude-real-home");
    wlog = join(sb.home, "claude-wrapper.log");
    writeFileSync(
      wrapper,
      `#!/bin/sh
echo "=== $(date +%T) args: $*" >> ${wlog}
echo "=== spawn $(date +%T)" >> ${wlog}.stdin
tee -a ${wlog}.stdin | env -u CLAUDE_CONFIG_DIR HOME=${homedir()} ${pre.claude} "$@" 2>>${wlog} | tee -a ${wlog}.stdout
`,
      { mode: 0o755 },
    );
    env.OPENCODE_CLAUDE_PATH = wrapper;
    Bun.spawnSync(["ln", "-sf", wrapper, join(sb.home, "bin", "claude")]);
    env.USER = process.env.USER ?? "";
    srv = await startServer(
      pre.opencode,
      env,
      work,
      join(sb.home, "serve.log"),
    );

    const login = Bun.spawnSync(
      [pre.opencode, "auth", "login", "claude-agent", "--server", srv.url],
      { env, cwd: work, stdin: "ignore" },
    );
    if (login.exitCode !== 0)
      throw new Error(
        `opencode auth login claude-agent exited ${login.exitCode}`,
      );
    const ready = await waitFor(async () => {
      const ml = (await srv!.api("GET", `/api/model?${locationQuery(work)}`))
        .json as { data?: { providerID: string; id: string }[] } | null;
      return (ml?.data ?? []).some(
        (m) => m.providerID === "claude-agent" && m.id === MODEL,
      );
    }, 90_000);
    if (!ready) throw new Error(`claude-agent/${MODEL} never appeared`);

    const s = await srv.api<{ data: { id: string } }>("POST", "/api/session", {
      title: "sentinal e2e claude agent",
      location: { directory: work },
    });
    sessionID = s.json?.data?.id ?? "";
    if (!sessionID)
      throw new Error(`session create failed: ${JSON.stringify(s)}`);
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    if (SKIP) return;
    console.log(
      `[opencode-v2-claude-agent.e2e] Claude Code results: ${results().length}, spawns: ${claudeInput().length}`,
    );
    await srv?.stop().catch(() => {});
    for (const p of listProjects())
      if (!projectsBefore.has(p) && p.includes("sentinal-e2e"))
        rmSync(join(projectsDir, p), { recursive: true, force: true });
    try {
      sb?.cleanup();
    } finally {
      assertNoRealEscape(realBefore);
    }
  }, 60_000);

  it.skipIf(!SKIP)(`skipped: ${SKIP_REASON}`, () => {
    expect(SKIP).toBe(true);
  });

  it.skipIf(SKIP)(
    "the first claude spawn's appendSystemPrompt carries the `sentinal-plan` entry",
    async () => {
      await turn("E2E-CA-1");
      const spawn = spawnWith("E2E-CA-1");
      expect(spawn).toBeDefined(); // served by claude-agent, not a fallback model
      const init = spawn!.find(
        (j) => j.request?.subtype === "initialize",
      )?.request;
      const sys = String(init?.appendSystemPrompt ?? "");
      expect(sys).toContain(
        '<context key="sentinal-plan">\n[Sentinal] Active plan: ',
      );
      expect(sys).toContain("Progress: 0/2");
      expect(results().length).toBeGreaterThan(0);
    },
    TIMEOUT,
  );

  it.skipIf(SKIP)(
    "a progress change reaches Claude Code as a `<system-update>` in a later user message",
    async () => {
      writeFileSync(planPath, planText(true));
      await turn("E2E-CA-2");
      const spawn = spawnWith("E2E-CA-2");
      expect(spawn).toBeDefined(); // still served by claude-agent
      const update = spawn!
        .filter((j) => j.type === "user")
        .map(userContent)
        .find((u) => u.includes("<system-update>"));
      expect(update).toBeDefined();
      expect(update).toContain('&lt;context key="sentinal-plan"&gt;');
      expect(update).toContain("Progress: 1/2");
    },
    TIMEOUT,
  );
});
