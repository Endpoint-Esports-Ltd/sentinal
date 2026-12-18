// Knowledge server E2E — OpenCode paths (Phase 8, approved deviation 4).
//
// The knowledge client lives in the sidecar, so both OpenCode adapters reach
// the server with no adapter change. Two smokes prove the paths work:
//
// - OpenCode 2 — REAL: the cached `@opencode/cli` (tests/e2e/harness/
//   opencode-v2.ts) with the INSTALLED V2 plugin and a fake model. A session
//   in a checkout of the shared origin restores the seeded remote memory into
//   `.sentinal/compact-state.json` (session.created), and a failing shell
//   call is auto-captured to the server (private, author = the job token).
// - OpenCode 1 — a BUNDLE SMOKE, not a real binary (OpenCode 1 and 2 cannot
//   coexist): the built `targets/opencode/dist/sentinal.mjs` is loaded in a
//   sandboxed `bun` subprocess with a mock plugin context and driven through
//   `event(session.created)` and `tool.execute.after` — same two assertions.
//
// Opt-in: bun run e2e:knowledge

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  assertEnvContained,
  assertNoRealEscape,
  snapshotRealDirs,
} from "./harness/sandbox.ts";
import {
  configureFakeProvider,
  ensureOpenCodeV2,
  linkOpenCodeBin,
  linkSentinalBin,
  locationQuery,
  serverEnv,
  startFakeModel,
  startServer,
  textOf,
  type ChatRequest,
  type Decision,
  type FakeModel,
  type V2Server,
} from "./harness/opencode-v2.ts";
import {
  assertKnowledgeEnvContained,
  knowledgeE2eSkip,
  waitFor,
} from "./knowledge/gate.ts";
import {
  listPhase8Containers,
  startPhase8Postgres,
  type Phase8Postgres,
} from "./knowledge/pg.ts";
import {
  createKnowledgeServer,
  type KnowledgeServer,
} from "./knowledge/server.ts";
import { createJob, type Job } from "./knowledge/job.ts";

const SKIP = await knowledgeE2eSkip();
if (SKIP) console.warn(`[knowledge-opencode] skipped: ${SKIP}`);

const REPO_ROOT = resolve(import.meta.dir, "..", "..");
const V1_BUNDLE = join(
  REPO_ROOT,
  "targets",
  "opencode",
  "dist",
  "sentinal.mjs",
);
const V1_SKIP = existsSync(V1_BUNDLE)
  ? null
  : `${V1_BUNDLE} is missing — run \`bun run build:opencode\``;
const cli = SKIP ? { bin: null, reason: SKIP } : ensureOpenCodeV2();
const V2_SKIP = cli.bin === null ? (cli.reason ?? "no opencode CLI") : null;
if (!SKIP && V1_SKIP)
  console.warn(`[knowledge-opencode] OC1 skipped: ${V1_SKIP}`);
if (!SKIP && V2_SKIP)
  console.warn(`[knowledge-opencode] OC2 skipped: ${V2_SKIP}`);

const ORIGIN = "https://github.com/acme/sprockets.git";
const SEED_TITLE = "Sprockets ship with the bismuth tolerance table";
const T = 600_000;

/** A Bash/shell failure the classifier keeps (non-zero exit, real error). */
const failingCommand = (module: string) =>
  `echo "error: Cannot find module '${module}' from 'src/${module}.ts'" >&2; exit 1`;

describe.skipIf(SKIP !== null)("knowledge E2E — OpenCode", () => {
  let realBefore: Record<string, string> = {};
  let root = "";
  let pg: Phase8Postgres | null = null;
  let server: KnowledgeServer | null = null;
  let token = "";
  const jobs: Job[] = [];
  let fake: FakeModel | null = null;
  let oc: V2Server | null = null;

  beforeAll(async () => {
    realBefore = snapshotRealDirs();
    root = mkdtempSync(join(tmpdir(), "p8-opencode-"));
    pg = await startPhase8Postgres();
    server = await createKnowledgeServer({ pg, db: "opencode", root });
    token = server.createToken({
      id: "agents",
      subject: "agents",
      scopes: ["knowledge:read", "knowledge:write"],
      namespaces: ["endpoint"],
    });
    server.adminOk(["namespaces", "create", "endpoint"]);
    server.adminOk([
      "namespaces",
      "set-rules",
      "endpoint",
      "--origin",
      "github.com/acme/*",
    ]);
    await server.start();

    // Job A (Claude Code / MCP) seeds the shared memory, then goes away.
    const seed = job("seed", join(root, "seed", "sprockets"));
    await seed.tool("memory_save", {
      title: SEED_TITLE,
      content: "Decision: sprocket tolerances come from the bismuth table.",
      type: "decision",
      project: seed.clone,
    });
    expect(await server.waitCount("title = $1", [SEED_TITLE], 1)).toBe(1);
    await seed.end();
    jobs.splice(jobs.indexOf(seed), 1);
  }, T);

  afterAll(async () => {
    await oc?.stop().catch(() => {});
    fake?.stop();
    for (const j of jobs.splice(0)) await j.end();
    await server?.dispose();
    pg?.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
    expect(listPhase8Containers().filter((x) => x === pg?.name)).toEqual([]);
    assertNoRealEscape(realBefore);
  }, T);

  function job(name: string, clone: string): Job {
    const j = createJob({
      root,
      name,
      origin: ORIGIN,
      clone,
      env: {
        SENTINAL_KNOWLEDGE_URL: server!.url,
        SENTINAL_KNOWLEDGE_TOKEN: token,
      },
    });
    jobs.push(j);
    return j;
  }

  const memoryContextOf = (clone: string): string => {
    try {
      const raw = readFileSync(
        join(clone, ".sentinal", "compact-state.json"),
        "utf8",
      );
      return String(
        (JSON.parse(raw) as { memoryContext?: string }).memoryContext ?? "",
      );
    } catch {
      return "";
    }
  };

  async function expectCaptured(module: string): Promise<void> {
    const where = "content LIKE $1";
    const params = [`%${module}%`];
    expect(await server!.waitCount(where, params, 1)).toBe(1);
    const [row] = await server!.query<{
      type: string;
      visibility: string;
      author: string;
    }>(
      `SELECT type, visibility, author FROM observations WHERE ${where}`,
      params,
    );
    expect(row).toMatchObject({
      type: "error",
      visibility: "private",
      author: "token:agents",
    });
  }

  it.skipIf(V2_SKIP !== null)(
    "OpenCode 2 (real binary): restores remote memory at session start and auto-captures a failure",
    async () => {
      const j = job("oc2", join(root, "oc2", "sprockets"));
      const sb = j.sb;
      linkSentinalBin(sb);
      const binDir = linkOpenCodeBin(sb, cli.bin!);
      sb.env.PATH = `${binDir}:${sb.env.PATH ?? ""}`;
      const install = sb.install("opencode");
      expect(install.exitCode).toBe(0);

      const marker = "oc2-ruthenium-shim";
      const decide = (body: ChatRequest): Decision => {
        const msgs = body.messages ?? [];
        if ((body.tools ?? []).length === 0) return { text: "E2E title" };
        const last = msgs[msgs.length - 1];
        if (last?.role === "tool") return { text: "ACK after tool" };
        if (textOf(last).includes("E2E_SHELLFAIL")) {
          return {
            tool: { name: "shell", args: { command: failingCommand(marker) } },
          };
        }
        return { text: "plain reply" };
      };
      fake = startFakeModel(decide, join(sb.home, "model-requests.jsonl"));
      configureFakeProvider(sb, fake.port);
      const env = {
        ...serverEnv(sb, binDir, `e2e-${sb.id}`),
        SENTINAL_KNOWLEDGE_URL: server!.url,
        SENTINAL_KNOWLEDGE_TOKEN: token,
      };
      assertEnvContained(env, sb.home);
      assertKnowledgeEnvContained(env, [root, sb.home]);
      oc = await startServer(
        cli.bin!,
        env,
        j.clone,
        join(sb.home, "serve.log"),
      );
      // Activate the location's plugin instance before the session exists, so
      // its event subscription sees `session.created` (as opencode-v2.e2e.ts).
      type PluginList = { data: { id: string; state?: { status?: string } }[] };
      await waitFor(
        async () => {
          const r = await oc!.api<PluginList>(
            "GET",
            `/api/plugin?${locationQuery(j.clone)}`,
          );
          return (
            r.json?.data?.find((p) => p.id === "sentinal")?.state?.status ===
            "active"
          );
        },
        "the sentinal plugin active for the checkout",
        60_000,
        500,
      );

      const created = await oc.api<{ data: { id: string } }>(
        "POST",
        "/api/session",
        {
          title: "knowledge e2e",
          location: { directory: j.clone },
        },
      );
      const id = created.json?.data?.id;
      expect(id).toBeTruthy();
      const restored = await waitFor(
        async () => memoryContextOf(j.clone).includes("bismuth tolerance"),
        "compact-state.json with the remote memory",
        90_000,
        500,
      ).then(
        () => true,
        () => false,
      );
      if (!restored) {
        const tail = (f: string) => {
          try {
            return readFileSync(f, "utf8").slice(-3000);
          } catch {
            return `(no ${f})`;
          }
        };
        console.error(
          [
            tail(join(j.sentinalHome, "plugin.debug.log")),
            tail(join(j.sentinalHome, "sidecar.log")),
            tail(join(sb.home, "serve.log")),
          ].join("\n-----\n"),
        );
      }
      expect(restored).toBe(true);
      expect(j.hasLocalDb()).toBe(true); // the check below reads a real DB
      expect(j.localTitles()).not.toContain(SEED_TITLE);

      const r = await oc.api("POST", `/api/session/${id}/prompt`, {
        text: "E2E_SHELLFAIL",
      });
      expect(r.status).toBeLessThan(400);
      await expectCaptured(marker);
    },
    T,
  );

  it.skipIf(V1_SKIP !== null)(
    "OpenCode 1 (bundle smoke, not a real binary): same restore and capture through the built V1 plugin",
    async () => {
      const j = job("oc1", join(root, "oc1", "sprockets"));
      await j.startSidecar();
      const marker = "oc1-osmium-shim";
      const script = join(j.home, "oc1-smoke.ts");
      writeFileSync(
        script,
        `const { SentinalPlugin } = await import(${JSON.stringify(V1_BUNDLE)});
const dir = ${JSON.stringify(j.clone)};
const logs = [];
const hooks = await SentinalPlugin({
  project: { name: "sprockets", path: dir },
  directory: dir,
  worktree: dir,
  client: {
    app: { log: async (o) => void logs.push(o.body.message) },
    session: { messages: async () => ({ data: [] }) },
  },
  $: () => undefined,
});
const sessionID = "ses_oc1_knowledge_e2e";
await hooks.event({ event: { type: "session.created", properties: { info: { id: sessionID } } } });
await hooks["tool.execute.after"](
  { tool: "bash", sessionID, callID: "call_oc1", args: { command: ${JSON.stringify(failingCommand(marker))} } },
  { title: "bash", output: ${JSON.stringify(`error: Cannot find module '${marker}' from 'src/${marker}.ts'\n`)}, metadata: { exit: 1 } },
);
await Bun.sleep(1500);
console.log(JSON.stringify({ ok: true, logs: logs.length }));
process.exit(0);
`,
      );
      j.guard();
      const p = Bun.spawn(["bun", script], {
        cwd: j.clone,
        env: j.env as Record<string, string>,
        stdout: "pipe",
        stderr: "pipe",
      });
      const timer = setTimeout(() => p.kill("SIGKILL"), 90_000);
      const [out, err] = await Promise.all([
        new Response(p.stdout).text(),
        new Response(p.stderr).text(),
      ]);
      await p.exited;
      clearTimeout(timer);
      expect({
        code: p.exitCode,
        out: out.trim().split("\n").pop(),
        err: err.slice(-500),
      }).toMatchObject({ code: 0, out: expect.stringContaining('"ok":true') });

      expect(memoryContextOf(j.clone)).toContain("bismuth tolerance");
      expect(j.hasLocalDb()).toBe(true); // the check below reads a real DB
      expect(j.localTitles()).not.toContain(SEED_TITLE);
      await expectCaptured(marker);
    },
    T,
  );
});
