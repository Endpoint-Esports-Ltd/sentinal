// MANUAL probe — OpenCode 2 + the built-in Claude Agent provider, using the developer's REAL
// Claude Code login. Not part of any npm script and contains no `bun:test` tests: run it with
//
//   bun run build:cli
//   PROBE_CLAUDE_BIN=<claude ≥ 2.1.345> bun tests/e2e/claude-agent-probe.e2e.ts
//
// Get a working Claude Code without touching the global install:
//   npm install --prefix "$TMPDIR/opencode/cc348" @anthropic-ai/claude-code@2.1.348
//   PROBE_CLAUDE_BIN="$TMPDIR/opencode/cc348/node_modules/.bin/claude"
// (Claude Code 2.1.287 fails with "did not report its version".)
//
// What it shows (docs/plans/2026-12-16-opencode-v2-instruction-entries-spike.md):
//   1. an instruction entry put from the `prompt` hook reaches Claude Code's system prompt
//      (`initialize.appendSystemPrompt`, `<context key="…">`), `context`-hook text does not;
//   2. a later update arrives as a `<system-update>` user message in the SAME claude process;
//   3. Sentinal's V2 plugin is active (TDD guard / MCP tools work through Claude Agent).
//
// Tricks it depends on (all required):
//   • OpenCode runs in a sandbox HOME; only `claude` gets the real HOME (login + keychain), via a
//     wrapper that also unsets CLAUDE_CONFIG_DIR (OpenCode sets it to <sandbox>/.claude per
//     request) and tees stdin/stdout to <sandbox>/claude-wrapper.log.{stdin,stdout};
//   • the wrapper is on PATH as `claude` AND in OPENCODE_CLAUDE_PATH;
//   • `opencode auth login claude-agent --server <url>` after the server starts;
//   • wait for `claude-agent/<model>` in /api/model before prompting — otherwise OpenCode
//     silently falls back to an `opencode/*-free` model.
// Claude Code writes transcripts to the REAL ~/.claude/projects/<cwd>; this probe deletes the
// `*sentinal-e2e*` folders it created. Cost: 3 small haiku requests (+1 per extra scenario).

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
} from "./harness/sandbox.ts";
import {
  ensureOpenCodeV2,
  linkOpenCodeBin,
  linkSentinalBin,
  serverEnv,
  startServer,
  waitFor,
  locationQuery,
} from "./harness/opencode-v2.ts";

const MODEL = process.env.PROBE_MODEL ?? "haiku";
const CLAUDE = process.env.PROBE_CLAUDE_BIN ?? Bun.which("claude") ?? "";
const KEEP = process.env.PROBE_KEEP === "1";
const out: Record<string, unknown> = { model: `claude-agent/${MODEL}` };
const log = (...a: unknown[]) => console.log("[probe]", ...a);

const ver = /(\d+)\.(\d+)\.(\d+)/.exec(
  CLAUDE
    ? Bun.spawnSync([CLAUDE, "--version"], { stdout: "pipe" }).stdout.toString()
    : "",
);
const tooOld =
  !ver ||
  Number(ver[1]) * 1e6 + Number(ver[2]) * 1e3 + Number(ver[3]) < 2001345;
if (tooOld) {
  console.error(
    `[probe] needs Claude Code >= 2.1.345 (PROBE_CLAUDE_BIN=${CLAUDE || "<unset>"}, got ${ver?.[0] ?? "none"})`,
  );
  process.exit(2);
}

const cli = ensureOpenCodeV2();
if (!cli.bin) throw new Error(cli.reason ?? "no opencode v2");
const projectsDir = join(homedir(), ".claude", "projects");
const listProjects = () =>
  existsSync(projectsDir)
    ? new Set(readdirSync(projectsDir))
    : new Set<string>();
const projectsBefore = listProjects();
const realBefore = snapshotRealDirs();
const sb = createSandbox();
for (const k of Object.keys(sb.env))
  if (k.startsWith("OPENCODE")) delete sb.env[k];
linkSentinalBin(sb);
const binDir = linkOpenCodeBin(sb, cli.bin);
sb.env.PATH = `${binDir}:${sb.env.PATH ?? ""}`;
const inst = sb.install("opencode");
if (inst.exitCode !== 0)
  throw new Error(`install failed ${inst.stdout}${inst.stderr}`);

// Config: Claude Agent only (no network MCP servers).
const cfgFile = join(sb.home, ".config", "opencode", "opencode.json");
const cfg = JSON.parse(readFileSync(cfgFile, "utf-8")) as {
  mcp?: Record<string, unknown>;
  model?: string;
};
for (const n of Object.keys(cfg.mcp ?? {}))
  if (n !== "sentinal") delete cfg.mcp![n];
cfg.model = `claude-agent/${MODEL}`;
writeFileSync(cfgFile, JSON.stringify(cfg, null, 2));

// Probe plugin: puts an entry from `prompt` (first turn), pushes a context-hook marker, records
// what the hooks saw. Keys must match ^[a-z0-9][a-z0-9._-]*$ (lowercase!).
const TOKEN = `ZQ-${Math.random().toString(36).slice(2, 8)}`;
const probeDir = join(sb.home, ".config", "opencode", "plugins", "zz-probe");
mkdirSync(probeDir, { recursive: true });
const probeLog = join(sb.home, "probe.jsonl");
writeFileSync(
  join(probeDir, "index.js"),
  `import { appendFileSync } from "node:fs";
const w = (o) => appendFileSync(${JSON.stringify(probeLog)}, JSON.stringify({ t: Date.now(), ...o }) + "\\n");
let turns = 0;
export default { id: "zz-probe", async setup(ctx) {
  await ctx.session.hook("prompt", async (e) => {
    turns++;
    try {
      await ctx.session.instructions.entry.put({ sessionID: e.sessionID, key: "probe-entry", value: ${JSON.stringify(TOKEN)} + "-ENTRY-v" + turns });
      w({ kind: "put", sessionID: e.sessionID, turn: turns, ok: true });
    } catch (err) { w({ kind: "put", ok: false, error: String(err?.message ?? err).slice(0, 300) }); }
  });
  await ctx.session.hook("context", (e) => {
    w({ kind: "context", sessionID: e.sessionID, model: e.model,
        sentinalBlocks: e.system.filter((p) => (p.text ?? "").includes("[Sentinal]")).length });
    e.system.push({ type: "text", text: ${JSON.stringify(TOKEN)} + "-HOOK (context-hook marker)" });
  });
}};
`,
);

// Project
const dir = join(sb.home, "project");
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, "README.md"), "probe\n");
const git = (...a: string[]) =>
  Bun.spawnSync(["git", "-c", "user.name=p", "-c", "user.email=p@x", ...a], {
    cwd: dir,
    env: sb.env as Record<string, string>,
  });
git("init", "-q");
git("add", ".");
git("commit", "-qm", "seed");
const work = realpathSync(dir);

// Server + claude wrapper (real HOME only for claude)
const env = serverEnv(sb, binDir, "probepw");
const wrapper = join(sb.home, "bin", "claude-real-home");
const wlog = join(sb.home, "claude-wrapper.log");
writeFileSync(
  wrapper,
  `#!/bin/sh
echo "=== $(date +%T) args: $*" >> ${wlog}
echo "=== spawn $(date +%T)" >> ${wlog}.stdin
tee -a ${wlog}.stdin | env -u CLAUDE_CONFIG_DIR HOME=${homedir()} ${CLAUDE} "$@" 2>>${wlog} | tee -a ${wlog}.stdout
`,
  { mode: 0o755 },
);
env.OPENCODE_CLAUDE_PATH = wrapper;
Bun.spawnSync(["ln", "-sf", wrapper, join(sb.home, "bin", "claude")]);
env.USER = process.env.USER ?? "";
const srv = await startServer(cli.bin, env, work, join(sb.home, "serve.log"));

type Msg = { type?: string; role?: string; text?: string; content?: unknown[] };
const textOf = (m: Msg): string =>
  m.text ??
  (Array.isArray(m.content)
    ? m.content.map((c) => (c as { text?: string }).text ?? "").join("")
    : "");
/** Newest first (as the API returns them). */
const messages = async (sid: string): Promise<Msg[]> => {
  const j = (await srv.api("GET", `/api/session/${sid}/message`)).json as
    { data?: Msg[] } | Msg[] | null;
  return Array.isArray(j) ? j : (j?.data ?? []);
};
const probe = (): Record<string, any>[] =>
  existsSync(probeLog)
    ? readFileSync(probeLog, "utf-8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
/** Every JSON line claude received on stdin, per spawn. */
const claudeInput = (): Record<string, any>[][] =>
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
                return [JSON.parse(l)];
              } catch {
                return [];
              }
            }),
        )
    : [];

async function turn(sid: string, text: string): Promise<string> {
  const r = await srv.api("POST", `/api/session/${sid}/prompt`, { text });
  if (r.status >= 400)
    throw new Error(`prompt ${r.status} ${JSON.stringify(r.json)}`);
  await Bun.sleep(1500);
  for (let i = 0; i < 40; i++) {
    await srv.api("POST", `/api/experimental/session/${sid}/wait`, {});
    const before = probe().length;
    await Bun.sleep(4000);
    if (probe().length === before) break;
  }
  const m = (await messages(sid)).find(
    (x) => (x.type ?? x.role) === "assistant",
  );
  return m ? textOf(m) : "";
}

const Q =
  "Do not use tools. Reply on one line with every token starting with ZQ- in your system prompt or this conversation (space-separated, exact), or NONE. Append (stale) to a token that was later superseded.";

try {
  const login = Bun.spawnSync(
    [cli.bin, "auth", "login", "claude-agent", "--server", srv.url],
    { env, cwd: work, stdin: "ignore" },
  );
  out.authLogin = login.exitCode;
  const ready = await waitFor(async () => {
    const ml = (await srv.api("GET", `/api/model?${locationQuery(work)}`))
      .json as {
      data?: { providerID: string; id: string }[];
    } | null;
    return (ml?.data ?? []).some(
      (m) => m.providerID === "claude-agent" && m.id === MODEL,
    );
  }, 90_000);
  if (!ready)
    throw new Error(`claude-agent/${MODEL} never appeared (not logged in?)`);

  const sid = (
    (
      await srv.api("POST", "/api/session", {
        title: "probe",
        location: { directory: work },
      })
    ).json as { data: { id: string } }
  ).data.id;
  out.reply1 = await turn(sid, Q);
  const ctx = probe().find((p) => p.kind === "context" && p.sessionID === sid);
  if (ctx?.model?.providerID !== "claude-agent")
    throw new Error(
      `NOT served by claude-agent: ${JSON.stringify(ctx?.model)}`,
    );
  out.reply2 = await turn(sid, Q);

  const spawns = claudeInput().filter((s) =>
    s.some(
      (j) =>
        j.type === "control_request" &&
        j.request?.appendSystemPrompt !== undefined,
    ),
  );
  const first = spawns[0] ?? [];
  const init = first.find((j) => j.request?.subtype === "initialize")?.request;
  const users = first
    .filter((j) => j.type === "user")
    .map((j) => JSON.stringify(j.message?.content));
  out.entryInSystemPrompt = String(init?.appendSystemPrompt ?? "").includes(
    `<context key="probe-entry">\n${TOKEN}-ENTRY-v1\n</context>`,
  );
  out.hookMarkerInSystemPrompt = JSON.stringify(init ?? {}).includes(
    `${TOKEN}-HOOK`,
  );
  out.updateAsSystemUpdate = users.some(
    (u) => u.includes("system-update") && u.includes(`${TOKEN}-ENTRY-v2`),
  );
  out.claudeSpawnsWithInit = spawns.length;
  out.putResults = probe().filter((p) => p.kind === "put");
} catch (e) {
  out.error = String(e);
} finally {
  await srv.stop();
  console.log(JSON.stringify(out, null, 2));
  for (const p of listProjects())
    if (!projectsBefore.has(p) && p.includes("sentinal-e2e")) {
      rmSync(join(projectsDir, p), { recursive: true, force: true });
      log("removed transcript folder", p);
    }
  if (KEEP) log("sandbox kept:", sb.home);
  else sb.cleanup();
  try {
    assertNoRealEscape(realBefore);
    log("real-escape: OK");
  } catch (e) {
    log("real-escape:", String(e).slice(0, 600));
  }
}
