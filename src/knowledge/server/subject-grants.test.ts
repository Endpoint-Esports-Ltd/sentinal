import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_CLAIM_MAPPING, mapClaims } from "../auth/index.js";
import { createAuthenticator } from "../auth/authenticate.js";
import {
  generateSigningKey,
  signJwt,
  startFakeIdp,
  type FakeIdp,
  type SigningKey,
} from "../auth/fake-idp.js";
import { createApp } from "./app.js";
import { createMemoryStorage } from "./storage/memory.js";
import type { ServerStorage } from "./storage/server-types.js";
import { createFakeEmbedder } from "./testing/fake-embedder.js";
import { PID_A, obs } from "./testing/app-fixture.js";
import {
  loadSubjectGrants,
  parseSubjectGrants,
  subjectGrantsResolver,
} from "./subject-grants.js";

const TENANT = "org-1";
const FILE = {
  version: 1,
  subjects: {
    "bot-1": {
      tenant: TENANT,
      scopes: ["knowledge:read", "knowledge:write"],
      namespaces: ["team-a"],
    },
    "bot-2": { tenant: "org-2", scopes: ["knowledge:admin"] },
  },
};

const mapping = (file: unknown = FILE) => ({
  ...DEFAULT_CLAIM_MAPPING,
  resolveGrants: subjectGrantsResolver(
    parseSubjectGrants(JSON.stringify(file)),
  ),
});

const claims = (sub: string, extra: Record<string, unknown> = {}) => ({
  sub,
  "urn:zitadel:iam:user:resourceowner:id": TENANT,
  ...extra,
});

describe("subject grants fallback", () => {
  it("should grant a mapped subject whose claims carry no roles", () => {
    const p = mapClaims(claims("bot-1"), "introspection", mapping());
    if (!("tenantId" in p)) throw new Error(p.description);
    expect([...p.scopes].sort()).toEqual(["knowledge:read", "knowledge:write"]);
    expect(p.namespaces).toEqual(new Set(["team-a"]));
    expect(p.projects).toBe("*");
  });

  it("should leave an unmapped subject without any scope (fail closed)", () => {
    const p = mapClaims(claims("stranger"), "introspection", mapping());
    if (!("tenantId" in p)) throw new Error(p.description);
    expect(p.scopes.size).toBe(0);
    expect(p.grants).toBeUndefined();
  });

  it("should ignore an entry whose tenant differs from the token's", () => {
    const p = mapClaims(claims("bot-2"), "introspection", mapping());
    if (!("tenantId" in p)) throw new Error(p.description);
    expect(p.scopes.size).toBe(0);
  });

  it("should let role claims win over the file", () => {
    const roles = {
      "urn:zitadel:iam:org:project:roles": {
        "knowledge:read": { [TENANT]: "x" },
      },
    };
    const p = mapClaims(claims("bot-1", roles), "introspection", mapping());
    if (!("tenantId" in p)) throw new Error(p.description);
    expect([...p.scopes]).toEqual(["knowledge:read"]);
    expect(p.namespaces).toEqual(new Set());
  });

  it("should still refuse a token without the tenant claim", () => {
    const p = mapClaims({ sub: "bot-1" }, "introspection", mapping());
    expect("tenantId" in p).toBe(false);
  });

  it("should reject invalid files", () => {
    const bad: unknown[] = [
      {},
      { version: 2, subjects: {} },
      { version: 1, subjects: { a: { tenant: "", scopes: [] } } },
      { version: 1, subjects: { a: { tenant: "t", scopes: ["root"] } } },
      {
        version: 1,
        subjects: { a: { tenant: "t", scopes: [], namespaces: ["Bad NS"] } },
      },
      {
        version: 1,
        subjects: { a: { tenant: "t", scopes: [], projects: ["nope"] } },
      },
      { version: 1, subjects: { "token:x": { tenant: "t", scopes: [] } } },
    ];
    for (const b of bad) {
      expect(() => parseSubjectGrants(JSON.stringify(b))).toThrow();
    }
    expect(() => parseSubjectGrants("{")).toThrow();
  });

  it("should load a file and name only the path on failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "subject-grants-"));
    const ok = join(dir, "ok.json");
    writeFileSync(ok, JSON.stringify(FILE));
    expect(typeof loadSubjectGrants(ok)).toBe("function");
    const bad = join(dir, "bad.json");
    writeFileSync(
      bad,
      '{"version":1,"subjects":{"a":{"tenant":"t","scopes":["secret-scope"]}}}',
    );
    expect(() => loadSubjectGrants(bad)).toThrow(bad);
    try {
      loadSubjectGrants(bad);
    } catch (e) {
      expect(String(e)).not.toContain("secret-scope");
    }
  });
});

describe("subject grants — an authenticated but unmapped OIDC subject", () => {
  const AUD = "knowledge-api";
  let idp: FakeIdp;
  let key: SigningKey;
  beforeAll(async () => {
    key = await generateSigningKey("ES256", "ec-grants");
    idp = startFakeIdp({ keys: [key] });
  });
  afterAll(() => idp.stop());

  async function setup() {
    const memory = createMemoryStorage();
    await memory.ensureTenant({ tenantId: TENANT, subject: "fixture" });
    memory.addNamespace(TENANT, "team-a");
    let writes = 0;
    const storage: ServerStorage = {
      ...memory,
      createObservation: (...a) => {
        writes++;
        return memory.createObservation(...a);
      },
    };
    const auth = createAuthenticator({
      modes: ["oidc"],
      oidc: { issuer: idp.issuer, audience: AUD, mapping: mapping() },
    });
    const fake = createFakeEmbedder();
    const app = createApp({
      storage,
      embedder: () => null,
      authenticate: (req, ctx) => auth.authenticate(req, ctx),
      readiness: async () => ({ ok: true, checks: {} }),
      config: {
        serverVersion: "test",
        exactMaxRows: 30_000,
        locateRatePerMin: 60,
        model: {
          id: fake.id,
          dim: fake.dim,
          dtype: fake.dtype,
          modelKey: fake.modelKey,
        },
      },
    });
    const token = (sub: string) =>
      signJwt(key, {
        iss: idp.issuer,
        aud: AUD,
        sub,
        exp: Math.floor(Date.now() / 1000) + 300,
        "urn:zitadel:iam:user:resourceowner:id": TENANT,
      });
    const call = async (
      method: string,
      path: string,
      sub: string,
      body?: unknown,
    ) =>
      app.fetch(
        new Request(`http://knowledge.test${path}`, {
          method,
          headers: {
            authorization: `Bearer ${await token(sub)}`,
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        }),
      );
    return { call, writes: () => writes };
  }

  it("should answer 404 PROJECT_NOT_FOUND to reads and writes and create no row", async () => {
    const { call, writes } = await setup();
    const P = `/v1/projects/${PID_A}`;
    // The mapped subject creates the project, so it exists for the stranger.
    const own = await call("POST", `${P}/observations`, "bot-1", obs());
    expect(own.status).toBeLessThan(300);
    expect(writes()).toBe(1);

    for (const r of [
      await call("GET", `${P}/stats`, "stranger"),
      await call("POST", `${P}/observations`, "stranger", obs()),
    ]) {
      expect(r.status).toBe(404);
      expect(await r.json()).toEqual({ error: "PROJECT_NOT_FOUND" });
    }
    expect(writes()).toBe(1);
    const stats = await call("GET", `${P}/stats`, "bot-1");
    expect(stats.status).toBe(200);
    expect(((await stats.json()) as { total: number }).total).toBe(1);
  });
});
