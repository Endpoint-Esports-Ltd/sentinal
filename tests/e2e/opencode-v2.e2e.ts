// OpenCode 2 E2E — the INSTALLED V2 plugin in a real `@opencode/cli@2.5.1`.
//
// NOTE: `*.e2e.ts` so a bare `bun test` never discovers it. Run with:
//   bun run build:cli && bun test ./tests/e2e/opencode-v2.e2e.ts
// (`OPENCODE_V2_VERSION=<ver>` tests another 2.x.)
//
// Everything runs in one sandbox (./harness/sandbox.ts): Sentinal is installed
// by the real installer (`sentinal install opencode --bundled`), so OpenCode 2
// loads the SHIPPED `plugins/sentinal/` next to the V1 `plugins/sentinal.mjs`
// it must ignore. A local fake OpenAI-compatible model scripted by keyword
// (./harness/opencode-v2.ts) stands in for a provider, so no credentials or
// hosted model are involved. One server serves every scenario; scenarios run
// in file order and each waits for its session to settle.
//
// Skips (never fails) when npm or the network cannot provide the CLI.

import { describe, it, expect, beforeAll, afterAll } from "bun:test";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  realpathSync,
  existsSync,
} from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import {
  createSandbox,
  snapshotRealDirs,
  assertNoRealEscape,
  type Sandbox,
} from "./harness/sandbox.ts";
import {
  OPENCODE_V2_VERSION,
  configureFakeProvider,
  ensureOpenCodeV2,
  linkOpenCodeBin,
  linkSentinalBin,
  locationQuery,
  serverEnv,
  startFakeModel,
  startServer,
  textOf,
  waitFor,
  type ChatRequest,
  type Decision,
  type FakeModel,
  type RecordedRequest,
  type V2Server,
} from "./harness/opencode-v2.ts";

const SETUP_TIMEOUT = 900_000; // first run downloads the CLI (~230 MB)
const TIMEOUT = 180_000;

const cli = ensureOpenCodeV2();
const SKIP = cli.bin === null;
const SKIP_REASON = cli.reason ?? "";
if (SKIP) console.warn(`[opencode-v2.e2e] SKIPPED: ${SKIP_REASON}`);

// ── Fake model script ────────────────────────────────────────────────────────

let work = ""; // the project directory (realpath), set in beforeAll
const FOO_SRC = "export const foo = 1;\n";
const PLAN_SLUG = "2026-12-15-e2e-v2";

function decide(body: ChatRequest): Decision {
  const msgs = body.messages ?? [];
  const tools = body.tools ?? [];
  if (tools.length === 0) return { text: "E2E title" }; // title generation
  const last = msgs[msgs.length - 1];
  if (last?.role === "tool") return { text: "ACK after tool" };
  const said = textOf(last);
  if (said.includes("[Sentinal]")) return { text: "Ignoring the reminder." };
  if (said.includes("E2E_EDIT"))
    return {
      tool: {
        name: "edit",
        args: {
          path: join(work, "src", "foo.ts"),
          oldString: "export const foo = 1;",
          newString: "export const foo = 2;",
        },
      },
    };
  if (said.includes("E2E_SHELLFAIL"))
    return {
      tool: {
        name: "shell",
        args: { command: "echo e2e-shell-failure-marker >&2; exit 3" },
      },
    };
  return { text: "plain reply" };
}

/** Requests that are agent turns (title generation sends no tools). */
const turns = (reqs: RecordedRequest[]) =>
  reqs.filter((r) => (r.body.tools ?? []).length > 0);
const lastMessage = (r: RecordedRequest) => {
  const m = r.body.messages ?? [];
  return m[m.length - 1];
};
const systemText = (r: RecordedRequest) =>
  (r.body.messages ?? [])
    .filter((m) => m.role === "system")
    .map(textOf)
    .join("\n");
/** Text of EVERY user-role message (notices may merge into another message). */
const userText = (r: RecordedRequest) =>
  (r.body.messages ?? [])
    .filter((m) => m.role === "user")
    .map(textOf)
    .join("\n");
const count = (hay: string, needle: string) => hay.split(needle).length - 1;
// Exact renderings (spike Decision 8, docs/plans/2026-12-16-opencode-v2-instruction-entries-spike.md).
const PLAN_ENTRY_OPEN =
  '<context key="sentinal-plan">\n[Sentinal] Active plan: ';
const PLAN_CHANGED =
  'The context under "sentinal-plan" changed and supersedes the previous value:\n&lt;context key="sentinal-plan"&gt;\n[Sentinal] Active plan: ';
const PLAN_REMOVED =
  'The context under "sentinal-plan" no longer applies. Disregard it.';
const toolNames = (r: RecordedRequest) =>
  (r.body.tools ?? []).map((t) => t.function?.name ?? "");

// ── Project fixture ──────────────────────────────────────────────────────────

function seedProject(sb: Sandbox): string {
  const dir = join(sb.home, "project");
  mkdirSync(join(dir, "docs", "plans"), { recursive: true });
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "foo.ts"), FOO_SRC);
  writeFileSync(
    join(dir, "docs", "plans", `${PLAN_SLUG}.md`),
    [
      "# E2E V2 Plan",
      "",
      "Status: IN_PROGRESS",
      "Type: Feature",
      "Approved: Yes",
      "",
      "## Progress Tracking",
      "",
      "- [ ] Task 1: Change foo",
      "",
    ].join("\n"),
  );
  const git = (...args: string[]) =>
    Bun.spawnSync(
      ["git", "-c", "user.name=e2e", "-c", "user.email=e2e@x", ...args],
      { cwd: dir, env: sb.env as Record<string, string> },
    );
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "seed");
  return realpathSync(dir);
}

// ── Suite ────────────────────────────────────────────────────────────────────

describe(`OpenCode ${OPENCODE_V2_VERSION} — installed V2 plugin`, () => {
  let realBefore: Record<string, string> = {};
  let sb: Sandbox | null = null;
  let fake: FakeModel | null = null;
  let srv: V2Server | null = null;
  let planPath = "";

  const sentDir = () => join(sb!.home, ".sentinal");

  async function sidecarHealthy(): Promise<boolean> {
    const sock = join(sentDir(), "sidecar.sock");
    if (!existsSync(sock)) return false;
    try {
      const r = await fetch("http://localhost/health", { unix: sock });
      return r.ok;
    } catch {
      return false;
    }
  }

  function queryDb<T>(sql: string, ...params: string[]): T[] {
    const file = join(sentDir(), "memory.db");
    if (!existsSync(file)) return [];
    const db = new Database(file, { readonly: true });
    try {
      return db.prepare(sql).all(...params) as T[];
    } catch {
      return [];
    } finally {
      db.close();
    }
  }

  async function createSession(title: string): Promise<string> {
    const r = await srv!.api<{ data: { id: string } }>("POST", "/api/session", {
      title,
      location: { directory: work },
    });
    const id = r.json?.data?.id;
    if (!id) throw new Error(`session create failed: ${JSON.stringify(r)}`);
    return id;
  }

  /** Wait until the session is idle and the fake model saw nothing new for 2 s. */
  async function settle(sessionID: string): Promise<void> {
    const deadline = Date.now() + 120_000;
    await Bun.sleep(1000);
    while (Date.now() < deadline) {
      await srv!.api("POST", `/api/experimental/session/${sessionID}/wait`, {});
      const seen = fake!.requests.length;
      await Bun.sleep(2000);
      if (fake!.requests.length === seen) return;
    }
    throw new Error(`session ${sessionID} did not settle`);
  }

  /** Prompt a session (new unless given) and return the requests it caused. */
  async function runPrompt(
    text: string,
    sessionID?: string,
  ): Promise<{ sessionID: string; requests: RecordedRequest[] }> {
    const id = sessionID ?? (await createSession(text));
    const start = fake!.requests.length;
    const r = await srv!.api("POST", `/api/session/${id}/prompt`, { text });
    if (r.status >= 400)
      throw new Error(`prompt failed: ${r.status} ${JSON.stringify(r.json)}`);
    await settle(id);
    return { sessionID: id, requests: fake!.requests.slice(start) };
  }

  beforeAll(async () => {
    if (SKIP) return;
    realBefore = snapshotRealDirs();
    sb = createSandbox();
    for (const k of Object.keys(sb.env))
      if (k.startsWith("OPENCODE")) delete sb.env[k];
    linkSentinalBin(sb);
    const binDir = linkOpenCodeBin(sb, cli.bin!);
    sb.env.PATH = `${binDir}:${sb.env.PATH ?? ""}`;

    const install = sb.install("opencode");
    if (install.exitCode !== 0)
      throw new Error(`install failed: ${install.stdout}\n${install.stderr}`);

    fake = startFakeModel(decide, join(sb.home, "model-requests.jsonl"));
    configureFakeProvider(sb, fake.port);
    work = seedProject(sb);
    planPath = join(work, "docs", "plans", `${PLAN_SLUG}.md`);

    // The spec row the TDD guard's `hasActiveSpec` reads (sandbox DB).
    const reg = sb.run(["register-plan", planPath, "--project", work], {
      cwd: work,
    });
    if (reg.exitCode !== 0)
      throw new Error(`register-plan failed: ${reg.stdout}${reg.stderr}`);

    srv = await startServer(
      cli.bin!,
      serverEnv(sb, binDir, `e2e-${sb.id}`),
      work,
      join(sb.home, "serve.log"),
    );
    // F11: the sidecar comes up a while after setup.
    if (!(await waitFor(sidecarHealthy, 60_000)))
      throw new Error("sandbox sidecar never became healthy");
  }, SETUP_TIMEOUT);

  afterAll(async () => {
    await srv?.stop().catch(() => {});
    fake?.stop();
    try {
      sb?.cleanup();
    } finally {
      if (!SKIP) assertNoRealEscape(realBefore);
    }
  }, 60_000);

  it.skipIf(!SKIP)(`skipped: ${SKIP_REASON}`, () => {
    expect(SKIP).toBe(true);
  });

  it.skipIf(SKIP)(
    "GET /api/plugin lists the active `sentinal` plugin (Truth 4)",
    async () => {
      type PluginList = {
        data: { id: string; state?: { status?: string } }[];
      };
      let found: PluginList["data"][number] | undefined;
      const ok = await waitFor(async () => {
        const r = await srv!.api<PluginList>(
          "GET",
          `/api/plugin?${locationQuery(work)}`,
        );
        found = r.json?.data?.find((p) => p.id === "sentinal");
        return found?.state?.status === "active";
      }, 30_000);
      expect(ok).toBe(true);
      expect(found?.id).toBe("sentinal");
    },
    TIMEOUT,
  );

  let firstTurn: RecordedRequest | undefined;
  let entrySession = "";

  it.skipIf(SKIP)(
    "instruction entry: the first request's system text carries `sentinal-plan` once (Truth 2)",
    async () => {
      const { sessionID, requests } = await runPrompt("E2E_PLAIN hello");
      entrySession = sessionID;
      firstTurn = turns(requests)[0];
      expect(firstTurn).toBeDefined();
      const sys = systemText(firstTurn!);
      expect(count(sys, PLAN_ENTRY_OPEN)).toBe(1);
      // Not ALSO pushed as a separate plugin system part.
      expect(count(sys, "[Sentinal] Active plan:")).toBe(1);
      expect(sys).toContain(PLAN_SLUG);
    },
    TIMEOUT,
  );

  it.skipIf(SKIP)(
    "Code Mode is off for `sentinal`: its MCP tools are direct tools (F12)",
    async () => {
      // The MCP server connects asynchronously; a later turn may be needed.
      let names = firstTurn ? toolNames(firstTurn) : [];
      const ok = await waitFor(async () => {
        if (names.includes("sentinal_spec_status")) return true;
        const { requests } = await runPrompt("E2E_PLAIN tools");
        names = turns(requests)[0] ? toolNames(turns(requests)[0]!) : [];
        return names.includes("sentinal_spec_status");
      }, 90_000);
      if (!ok) console.error("tools seen:", names.join(", "));
      expect(ok).toBe(true);
    },
    TIMEOUT,
  );

  it.skipIf(SKIP)(
    "TDD guard rejects an edit of a guarded file without a RED test (Truth 4)",
    async () => {
      const { requests } = await runPrompt("E2E_EDIT change foo");
      const toolReplies = requests
        .map(lastMessage)
        .filter((m) => m?.role === "tool")
        .map(textOf);
      expect(toolReplies.length).toBeGreaterThan(0);
      expect(toolReplies.join("\n")).toContain("[Sentinal TDD Guard]");
      expect(readFileSync(join(work, "src", "foo.ts"), "utf-8")).toBe(FOO_SRC);
    },
    TIMEOUT,
  );

  it.skipIf(SKIP)(
    "a failing shell command becomes an auto-capture-failure observation",
    async () => {
      const { sessionID } = await runPrompt("E2E_SHELLFAIL run it");
      type Row = { title: string; metadata: string };
      let rows: Row[] = [];
      const ok = await waitFor(() => {
        rows = queryDb<Row>(
          "SELECT title, metadata FROM observations WHERE session_id = ? AND metadata LIKE '%auto-capture-failure%'",
          sessionID,
        );
        return rows.length > 0;
      }, 30_000);
      expect(ok).toBe(true);
      const meta = JSON.parse(rows[0]!.metadata) as Record<string, unknown>;
      expect(meta.source).toBe("auto-capture-failure");
      expect(meta.exitCode).toBe(3);
    },
    TIMEOUT,
  );

  it.skipIf(SKIP)(
    "stop-guard nudges an idling owner session, and stops after 3 (Truth 5)",
    async () => {
      const sessionID = await createSession("E2E_IDLE owner");
      // The plugin registers the session with the sidecar on session.created;
      // then the plan is (re)registered as OWNED by it.
      const known = await waitFor(
        () =>
          queryDb("SELECT id FROM sessions WHERE id = ?", sessionID).length > 0,
        30_000,
      );
      expect(known).toBe(true);
      const reg = sb!.run(
        ["register-plan", planPath, "--project", work, "--session", sessionID],
        { cwd: work },
      );
      expect(reg.exitCode).toBe(0);
      const owner = queryDb<{ session_id: string }>(
        "SELECT session_id FROM specs WHERE slug = ?",
        PLAN_SLUG,
      );
      expect(owner[0]?.session_id).toBe(sessionID);

      const { requests } = await runPrompt("E2E_IDLE just reply", sessionID);
      const agentTurns = turns(requests);
      const nudges = agentTurns.filter((r) => {
        const m = lastMessage(r);
        return m?.role === "user" && textOf(m).includes("[Sentinal]");
      });
      // The session continued: the model got follow-up requests carrying the
      // synthetic `[Sentinal]` text — exactly NUDGE_BUDGET (3), no more.
      expect(nudges.length).toBe(3);
      expect(agentTurns.length).toBe(4);
      expect(textOf(lastMessage(nudges[0]!))).toContain("[Sentinal]");
    },
    TIMEOUT,
  );

  // Truth 3 runs AFTER the stop-guard scenario: that one needs the plan IN_PROGRESS.
  it.skipIf(SKIP)(
    "instruction entry: a progress change is announced in the next turn (Truth 3a)",
    async () => {
      expect(entrySession).not.toBe("");
      const plan = readFileSync(planPath, "utf-8");
      writeFileSync(planPath, plan.replace("- [ ] Task 1", "- [x] Task 1"));
      const { requests } = await runPrompt("E2E_PLAIN progress", entrySession);
      const first = turns(requests)[0];
      expect(first).toBeDefined();
      const users = userText(first!);
      expect(users).toContain(PLAN_CHANGED);
      const notice = users.slice(users.indexOf(PLAN_CHANGED));
      expect(notice.split("&lt;/context&gt;")[0]).toContain("Progress: 1/1");
    },
    TIMEOUT,
  );

  it.skipIf(SKIP)(
    "instruction entry: a VERIFIED plan's entry is removed with a notice (Truth 3b)",
    async () => {
      const plan = readFileSync(planPath, "utf-8");
      writeFileSync(
        planPath,
        plan.replace("Status: IN_PROGRESS", "Status: VERIFIED"),
      );
      const { requests } = await runPrompt("E2E_PLAIN verified", entrySession);
      const first = turns(requests)[0];
      expect(first).toBeDefined();
      expect(userText(first!)).toContain(PLAN_REMOVED);
    },
    TIMEOUT,
  );

  it.skipIf(SKIP)(
    "`sentinal doctor` reports OpenCode major 2 and the V2 artifact (Truth 8)",
    () => {
      const r = sb!.run(["doctor"], { cwd: work });
      const out = r.stdout + r.stderr;
      expect(out).toContain(`OpenCode ${OPENCODE_V2_VERSION} (major 2)`);
      expect(out).toContain("[V2] plugins/sentinal/index.js: installed");
      expect(out).toContain("[V1] plugins/sentinal.mjs: installed");
    },
    TIMEOUT,
  );
});
