// Knowledge server E2E — the drain-time binding check (Phase 6 security
// carry-over, Phase 8).
//
// Writes are queued (the route is down), then something about WHERE they
// would go changes: the route's URL, the static token's subject, or the
// OIDC login identity (another subject, another tenant). `sentinal knowledge
// flush` must then dead-letter them instead of sending them under the new
// identity, and `knowledge dead-letters` shows ids and counts only — never
// memory content. An OIDC refresh of the SAME identity still drains.
//
// The OIDC cases use the test device-flow IdP (./knowledge/idp.ts) and the
// real `sentinal knowledge login`; the server runs AUTH=tokens,oidc.
//
// Opt-in: bun run e2e:knowledge

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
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
import { startFaultProxy, type FaultProxy } from "./knowledge/proxy.ts";
import { startDeviceIdp, type DeviceIdp } from "./knowledge/idp.ts";

const SKIP = await knowledgeE2eSkip();
if (SKIP) console.warn(`[knowledge-security] skipped: ${SKIP}`);

const ORIGIN = "https://github.com/acme/vault.git";
const AUDIENCE = "knowledge-e2e";
const ROLES = ["knowledge:endpoint:read", "knowledge:endpoint:write"];
const T = 300_000;

describe.skipIf(SKIP !== null)("knowledge E2E — dead letters", () => {
  let realBefore: Record<string, string> = {};
  let root = "";
  let pg: Phase8Postgres | null = null;
  let server: KnowledgeServer | null = null;
  let idp: DeviceIdp | null = null;
  let p1: FaultProxy | null = null;
  let p2: FaultProxy | null = null;
  const tokens: Record<string, string> = {};
  const jobs: Job[] = [];
  let n = 0;

  beforeAll(async () => {
    realBefore = snapshotRealDirs();
    root = mkdtempSync(join(tmpdir(), "p8-security-"));
    idp = await startDeviceIdp({ audience: AUDIENCE });
    pg = await startPhase8Postgres();
    server = await createKnowledgeServer({
      pg,
      db: "security",
      root,
      auth: "tokens,oidc",
      oidc: { issuer: idp.issuer, audience: AUDIENCE },
    });
    for (const who of ["carol", "dave"]) {
      tokens[who] = server.createToken({
        id: who,
        subject: who,
        scopes: ["knowledge:read", "knowledge:write"],
        namespaces: ["endpoint"],
      });
    }
    for (const tenant of ["default", "org-acme", "org-globex"]) {
      server.adminOk(["namespaces", "create", "endpoint", "--tenant", tenant]);
      server.adminOk([
        "namespaces",
        "set-rules",
        "endpoint",
        "--origin",
        "github.com/acme/*",
        "--tenant",
        tenant,
      ]);
    }
    await server.start();
    p1 = await startFaultProxy(server.url);
    p2 = await startFaultProxy(server.url);
  }, T);

  beforeEach(() => {
    p1!.setMode("pass");
    p2!.setMode("pass");
  });

  afterAll(async () => {
    for (const j of jobs.splice(0)) await j.end();
    p1?.stop();
    p2?.stop();
    idp?.stop();
    await server?.dispose();
    pg?.dispose();
    if (root) rmSync(root, { recursive: true, force: true });
    expect(listPhase8Containers().filter((x) => x === pg?.name)).toEqual([]);
    assertNoRealEscape(realBefore);
  }, T);

  const job = (env: Record<string, string>, knowledgeJson?: unknown) => {
    n++;
    const j = createJob({
      root,
      name: `sec-${n}`,
      origin: ORIGIN,
      clone: join(root, `job-${n}`, "vault"),
      env,
      knowledgeJson,
    });
    jobs.push(j);
    return j;
  };

  const save = (j: Job, marker: string) =>
    j.tool("memory_save", {
      title: `Vault note ${marker}`,
      content: `Queued while the route was down — ${marker}.`,
      type: "decision",
      project: j.clone,
    });

  /** Flush, then prove the row was held back by the binding check. */
  async function expectDeadLettered(j: Job, marker: string) {
    expect((await fetch(`${server!.url}/readyz`)).status).toBe(200);
    const flush = await j.cli(["knowledge", "flush", "--timeout", "30s"]);
    expect(`${flush.stdout}${flush.stderr}`).toMatch(/dead letters [1-9]/);
    const dl = await j.cli(["knowledge", "dead-letters"]);
    expect(dl.exitCode).toBe(0);
    expect(dl.stdout).toMatch(/^1 dead letter\(s\):/m);
    expect(dl.stdout).toMatch(/^#\d+ create /m);
    // ids and counts only — never the memory's content.
    expect(`${dl.stdout}${dl.stderr}`).not.toContain(marker);
    expect(await server!.count("title = $1", [`Vault note ${marker}`])).toBe(0);
  }

  const loginJson = (url: string) => ({
    servers: [
      {
        name: "corp",
        url,
        login: true,
        oidc: { issuer: idp!.issuer, clientId: "sentinal-cli" },
      },
    ],
  });

  async function login(j: Job) {
    const r = await j.cli(["knowledge", "login"], { timeoutMs: 60_000 });
    expect(`${r.stdout}${r.stderr}`).not.toMatch(/eyJ[\w-]+\./); // no JWT printed
    expect(r.exitCode).toBe(0);
  }

  it(
    "dead-letters queued writes when the route's url changes",
    async () => {
      const marker = "url-change-vanadium-7781";
      const j = job({
        SENTINAL_KNOWLEDGE_URL: p1!.url,
        SENTINAL_KNOWLEDGE_TOKEN: tokens.carol!,
      });
      await j.startSidecar();
      p1!.setMode("down");
      await save(j, marker);
      await j.setEnv({ SENTINAL_KNOWLEDGE_URL: p2!.url });
      await expectDeadLettered(j, marker);
    },
    T,
  );

  it(
    "dead-letters queued writes when the static token belongs to another subject",
    async () => {
      const marker = "token-subject-chromium-4410";
      const j = job({
        SENTINAL_KNOWLEDGE_URL: p1!.url,
        SENTINAL_KNOWLEDGE_TOKEN: tokens.carol!,
      });
      await j.startSidecar();
      p1!.setMode("down");
      await save(j, marker);
      await j.setEnv({ SENTINAL_KNOWLEDGE_TOKEN: tokens.dave! });
      p1!.setMode("pass");
      await expectDeadLettered(j, marker);
    },
    T,
  );

  for (const change of [
    { name: "subject", next: { sub: "user-bob", tenant: "org-acme" } },
    { name: "tenant", next: { sub: "user-alice", tenant: "org-globex" } },
  ]) {
    it(
      `dead-letters queued writes after a re-login as another ${change.name}`,
      async () => {
        const marker = `login-${change.name}-scandium-${n}`;
        const j = job({}, loginJson(p1!.url));
        idp!.setIdentity({
          sub: "user-alice",
          tenant: "org-acme",
          roles: ROLES,
        });
        await login(j);
        await j.startSidecar();
        // The login really works: a first write lands as the OIDC subject.
        const warm = `warmup-${change.name}-${n}`;
        await save(j, warm);
        expect(
          await server!.waitCount("content LIKE $1", [`%${warm}%`], 1),
        ).toBe(1);
        expect(
          (
            await server!.query<{ author: string }>(
              "SELECT author FROM observations WHERE content LIKE $1",
              [`%${warm}%`],
            )
          )[0]?.author,
        ).toBe("user-alice");

        p1!.setMode("down");
        await save(j, marker);
        idp!.setIdentity({ ...change.next, roles: ROLES });
        await login(j);
        p1!.setMode("pass");
        await expectDeadLettered(j, marker);
      },
      T,
    );
  }

  it(
    "still drains after an OIDC refresh of the same identity",
    async () => {
      const marker = "refresh-same-identity-yttrium-9902";
      const j = job({}, loginJson(p1!.url));
      idp!.setIdentity({ sub: "user-alice", tenant: "org-acme", roles: ROLES });
      idp!.setAccessTtl(120); // inside the client's 5-minute refresh window
      await login(j);
      const before = idp!.refreshes();
      await j.startSidecar();
      p1!.setMode("down");
      await save(j, marker);
      p1!.setMode("pass");
      const flush = await j.cli(["knowledge", "flush", "--timeout", "60s"]);
      expect(flush.exitCode).toBe(0);
      expect(flush.stdout).toMatch(/unsent 0 \(dead letters 0\)/);
      expect(idp!.refreshes()).toBeGreaterThan(before);
      expect(await server!.count("title = $1", [`Vault note ${marker}`])).toBe(
        1,
      );
      idp!.setAccessTtl(3600);
    },
    T,
  );
});
