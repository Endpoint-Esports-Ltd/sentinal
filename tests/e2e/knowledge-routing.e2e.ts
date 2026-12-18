// Knowledge server E2E — routing, namespaces and discovery (D9/D10), Phase 8.
//
// - One server, namespaces `endpoint` (github.com/acme/*) and `hcd`
//   (github.com/globex/*): each origin lands in its namespace; a token
//   limited to `endpoint` cannot see the globex project (404, byte-identical
//   to an unknown id) and its job keeps that project's memory local.
// - `projects move` by the admin: a `*` token keeps working, config unchanged.
// - Two servers (two databases, one container): `match` routes acme → s1 and
//   globex → s2; discovery (`/v1/locate`) finds a project assigned on s2 only;
//   an ambiguous project stays local with one notification, and `knowledge
//   push --non-interactive` reports it unresolved.
// - Overlapping namespace rules: a direct POST is 409 PROJECT_UNASSIGNED
//   with `writableNamespaces`; the client keeps the write local.
// - A project-local `.sentinal/knowledge.json` naming `url` is a hard error.
//
// Opt-in: bun run e2e:knowledge

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertNoRealEscape, snapshotRealDirs } from "./harness/sandbox.ts";
import { knowledgeE2eSkip } from "./knowledge/gate.ts";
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
if (SKIP) console.warn(`[knowledge-routing] skipped: ${SKIP}`);

const ACME = "https://github.com/acme/rockets.git";
const GLOBEX = "https://github.com/globex/turbines.git";
const T = 300_000;
const RW = ["knowledge:read", "knowledge:write"];

/** The project id `knowledge servers` reports for the job's checkout. */
async function projectIdOf(j: Job): Promise<string> {
  const r = await j.cli(["knowledge", "servers"]);
  const m = /project id (pid1_[0-9a-f]{64})/.exec(`${r.stdout}${r.stderr}`);
  if (!m) throw new Error(`no project id in: ${r.stdout}${r.stderr}`);
  return m[1]!;
}

describe.skipIf(SKIP !== null)("knowledge E2E — routing", () => {
  let realBefore: Record<string, string> = {};
  let root = "";
  let pg: Phase8Postgres | null = null;
  let s1: KnowledgeServer | null = null;
  let s2: KnowledgeServer | null = null;
  const tok: Record<string, string> = {};
  const jobs: Job[] = [];
  let n = 0;

  beforeAll(async () => {
    realBefore = snapshotRealDirs();
    root = mkdtempSync(join(tmpdir(), "p8-routing-"));
    pg = await startPhase8Postgres();
    s1 = await createKnowledgeServer({ pg, db: "routing1", root });
    s2 = await createKnowledgeServer({ pg, db: "routing2", root });
    tok.writer = s1.createToken({
      id: "writer",
      subject: "writer",
      scopes: RW,
      namespaces: ["endpoint", "hcd"],
    });
    tok.endpointOnly = s1.createToken({
      id: "endpoint-only",
      subject: "endpoint-only",
      scopes: RW,
      namespaces: ["endpoint"],
    });
    tok.star = s1.createToken({
      id: "star",
      subject: "star",
      scopes: RW,
      namespaces: "*",
    });
    tok.s2 = s2.createToken({
      id: "agents2",
      subject: "agents2",
      scopes: RW,
      namespaces: "*",
    });
    for (const [ns, origin] of [
      ["endpoint", "github.com/acme/*"],
      ["hcd", "github.com/globex/*"],
    ] as const) {
      s1.adminOk(["namespaces", "create", ns]);
      s1.adminOk(["namespaces", "set-rules", ns, "--origin", origin]);
      s2.adminOk(["namespaces", "create", ns]);
      s2.adminOk(["namespaces", "set-rules", ns, "--origin", origin]);
    }
    await s1.start();
    await s2.start();
  }, T);

  afterAll(async () => {
    for (const j of jobs.splice(0)) await j.end();
    await s1?.dispose();
    await s2?.dispose();
    pg?.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
    expect(listPhase8Containers().filter((x) => x === pg?.name)).toEqual([]);
    assertNoRealEscape(realBefore);
  }, T);

  const job = (
    origin: string,
    env: Record<string, string>,
    knowledgeJson?: unknown,
  ) => {
    n++;
    const j = createJob({
      root,
      name: `route-${n}`,
      origin,
      clone: join(root, `job-${n}`, origin.includes("acme") ? "rk" : "tb"),
      env,
      knowledgeJson,
    });
    jobs.push(j);
    return j;
  };
  const viaS1 = (token: string) => ({
    SENTINAL_KNOWLEDGE_URL: s1!.url,
    SENTINAL_KNOWLEDGE_TOKEN: token,
  });
  const save = (j: Job, title: string) =>
    j.tool("memory_save", {
      title,
      content: `${title} (routing scenario).`,
      type: "decision",
      project: j.clone,
    });

  it(
    "assigns each origin to its namespace and hides the other namespace's project",
    async () => {
      const acme = job(ACME, viaS1(tok.writer!));
      const globex = job(GLOBEX, viaS1(tok.writer!));
      await save(acme, "Rockets: the boron ignition checklist");
      await save(globex, "Turbines: the lanthanum blade torque");
      const acmePid = await projectIdOf(acme);
      const globexPid = await projectIdOf(globex);
      expect(s1!.adminOk(["projects", "list", "endpoint"])).toContain(acmePid);
      expect(s1!.adminOk(["projects", "list", "hcd"])).toContain(globexPid);
      expect(s1!.adminOk(["projects", "list", "endpoint"])).not.toContain(
        globexPid,
      );

      // endpoint-only: the globex project is invisible — same 404 bytes as
      // a project id that does not exist anywhere.
      const get = async (pid: string) => {
        const r = await fetch(
          `${s1!.url}/v1/projects/${pid}/observations?ids=1`,
          { headers: { authorization: `Bearer ${tok.endpointOnly}` } },
        );
        return { status: r.status, body: await r.text() };
      };
      const hidden = await get(globexPid);
      const unknown = await get(`pid1_${"0".repeat(64)}`);
      expect(hidden.status).toBe(404);
      expect(hidden.body).toContain("PROJECT_NOT_FOUND");
      expect(hidden).toEqual(unknown);

      // …and a job with that token on a globex checkout stays local.
      const limited = job(GLOBEX, viaS1(tok.endpointOnly!));
      await limited.startSidecar();
      const title = "Turbines local-only: the cerium coolant note";
      expect(await save(limited, title)).toContain("Saved observation #");
      await Bun.sleep(1500);
      expect(await s1!.count("title = $1", [title])).toBe(0);
      const found = await limited.tool("memory_search", {
        query: "lanthanum blade torque",
        project: limited.clone,
      });
      expect(found).not.toContain("lanthanum");
    },
    T,
  );

  it(
    "keeps a `*` token working after the admin moves the project",
    async () => {
      const j = job(ACME, viaS1(tok.star!));
      await save(j, "Rockets before move: the argon purge order");
      const pid = await projectIdOf(j);
      const moved = s1!.adminOk(["projects", "move", pid, "hcd"]);
      expect(moved).toContain("moved");
      await save(j, "Rockets after move: the xenon valve timing");
      expect(
        await s1!.waitCount(
          "title = $1",
          ["Rockets after move: the xenon valve timing"],
          1,
        ),
      ).toBe(1);
      const found = await j.tool("memory_search", {
        query: "argon purge order",
        project: j.clone,
      });
      expect(found).toContain("argon purge order");
      expect(s1!.adminOk(["projects", "list", "hcd"])).toContain(pid);
    },
    T,
  );

  const twoServers = (extra: { s1?: object; s2?: object } = {}) => ({
    servers: [
      { name: "s1", url: s1!.url, token: tok.star, ...extra.s1 },
      { name: "s2", url: s2!.url, token: tok.s2, ...extra.s2 },
    ],
  });

  it(
    "routes by `match` across two servers",
    async () => {
      const cfg = twoServers({
        s1: { match: { origins: ["github.com/acme/*"] } },
        s2: { match: { origins: ["github.com/globex/*"] } },
      });
      // Fresh origins: a project already assigned on s1 would be found by
      // discovery, which comes before `match` (D10 step 2 before step 3).
      const acme = job("https://github.com/acme/boosters.git", {}, cfg);
      const globex = job("https://github.com/globex/compressors.git", {}, cfg);
      const a = "Rockets two-server: the helium ballast rule";
      const g = "Turbines two-server: the krypton bearing rule";
      await save(acme, a);
      await save(globex, g);
      expect(await s1!.waitCount("title = $1", [a], 1)).toBe(1);
      expect(await s2!.waitCount("title = $1", [g], 1)).toBe(1);
      expect(await s2!.count("title = $1", [a])).toBe(0);
      expect(await s1!.count("title = $1", [g])).toBe(0);
    },
    T,
  );

  it(
    "discovers a project assigned on one server only (no `match`)",
    async () => {
      // Assign the project on s2 out of band (admin CLI).
      const probe = job(
        "https://github.com/acme/discovered.git",
        {},
        twoServers({ s1: { discover: false } }),
      );
      const pid = await projectIdOf(probe);
      s2!.adminOk(["projects", "assign", pid, "endpoint"]);

      const fresh = job(
        "https://github.com/acme/discovered.git",
        {},
        twoServers(),
      );
      const r = await fresh.cli(["knowledge", "servers"]);
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toMatch(/s2\/endpoint via locate/);
      const title = "Discovered: the radon vent schedule";
      await save(fresh, title);
      expect(await s2!.waitCount("title = $1", [title], 1)).toBe(1);
      expect(await s1!.count("title = $1", [title])).toBe(0);
    },
    T,
  );

  it(
    "keeps an ambiguous project local with one notification; push reports it unresolved",
    async () => {
      const j = job("https://github.com/acme/ambiguous.git", {}, twoServers());
      await j.startSidecar();
      const titles = [
        "Ambiguous one: the neon sign rule",
        "Ambiguous two: the sodium lamp rule",
      ];
      for (const t of titles) await save(j, t);
      await Bun.sleep(1000);
      for (const t of titles) {
        expect(await s1!.count("title = $1", [t])).toBe(0);
        expect(await s2!.count("title = $1", [t])).toBe(0);
      }
      expect(j.localTitles()).toEqual(expect.arrayContaining(titles));
      const unresolved = j
        .localNotifications()
        .filter((x) => x.source === "knowledge-unresolved");
      expect(unresolved).toHaveLength(1);
      const digest = await j.hook("shared", "session-start", {
        hook_event_name: "SessionStart",
        source: "startup",
      });
      expect(digest.exitCode).toBe(0);
      expect(`${digest.stdout}${digest.stderr}`).toContain(
        "project not resolved",
      );

      const push = await j.cli(["knowledge", "push", "--non-interactive"]);
      expect(push.exitCode).toBe(1);
      expect(`${push.stdout}${push.stderr}`).toContain("unresolved");
    },
    T,
  );

  it(
    "answers 409 PROJECT_UNASSIGNED for overlapping rules; the client keeps the write local",
    async () => {
      s1!.adminOk(["namespaces", "create", "overlap-a"]);
      s1!.adminOk(["namespaces", "create", "overlap-b"]);
      for (const ns of ["overlap-a", "overlap-b"]) {
        s1!.adminOk([
          "namespaces",
          "set-rules",
          ns,
          "--origin",
          "github.com/initech/*",
        ]);
      }
      const origin = "https://github.com/initech/printers.git";
      const j = job(origin, viaS1(tok.star!));
      const pid = await projectIdOf(j);
      const direct = await fetch(`${s1!.url}/v1/projects/${pid}/observations`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${tok.star}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          uid: Bun.randomUUIDv7(),
          sessionId: "e2e-direct",
          type: "decision",
          title: "Direct write to an overlapping project",
          content: "Should be refused with 409.",
          timestamp: Date.now(),
          visibility: "team",
          // Rules match on the normalized origin the client sends.
          displayName: "github.com/initech/printers",
        }),
      });
      expect(direct.status).toBe(409);
      const body = (await direct.json()) as {
        error: string;
        writableNamespaces?: string[];
      };
      expect(body.error).toBe("PROJECT_UNASSIGNED");
      expect([...(body.writableNamespaces ?? [])].sort()).toEqual([
        "overlap-a",
        "overlap-b",
      ]);

      await j.startSidecar();
      const title = "Printers: the toner rule stays local";
      expect(await save(j, title)).toContain("Saved observation #");
      await Bun.sleep(1500);
      expect(await s1!.count("title = $1", [title])).toBe(0);
      expect(j.localTitles()).toContain(title);
    },
    T,
  );

  const withBadProjectFile = () => {
    const j = job(ACME, viaS1(tok.star!));
    mkdirSync(join(j.clone, ".sentinal"), { recursive: true });
    writeFileSync(
      join(j.clone, ".sentinal", "knowledge.json"),
      JSON.stringify({ url: "https://knowledge.example.com" }),
    );
    return j;
  };

  it(
    "keeps a project with a project-local `url` local and says why (agents)",
    async () => {
      const j = withBadProjectFile();
      await j.startSidecar();
      const title = "Rockets bad project file: the iodine rule";
      expect(await save(j, title)).toContain("Saved observation #");
      await Bun.sleep(1000);
      expect(await s1!.count("title = $1", [title])).toBe(0);
      const notes = j
        .localNotifications()
        .filter((x) => x.source === "knowledge-config");
      expect(notes).toHaveLength(1);
    },
    T,
  );

  // FOLLOW-UP "CLI ignores the D10 hard error for project-local server keys"
  // (master plan, Deferred follow-ups; recorded by the coordinator in Phase
  // 8): interactive resolution suppresses the `knowledge-config` notice and
  // nothing else reports it, so `knowledge servers` prints "local (no server
  // covers this project)" and exits 0 for a project-local file that names
  // `url` — D10 calls that key a hard error. Flip to it() once fixed.
  it.failing(
    "`knowledge servers` exits non-zero naming a forbidden project-local key",
    async () => {
      const j = withBadProjectFile();
      const r = await j.cli(["knowledge", "servers"]);
      expect(`${r.stdout}${r.stderr}`).toMatch(/url is not allowed/);
      expect(r.exitCode).not.toBe(0);
    },
    T,
  );
});
