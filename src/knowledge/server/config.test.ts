import { describe, expect, it } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadServerConfig, requireDatabaseUrl } from "./config.js";

const P = "SENTINAL_KNOWLEDGE_SERVER_";
const URL_SECRET = "postgres://app:supersecret@db.internal/knowledge";

describe("loadServerConfig", () => {
  it("should apply the documented defaults", () => {
    const c = loadServerConfig({ SENTINAL_HOME: "/h" });
    expect(c).toMatchObject({
      appRole: "sentinal_app",
      port: 7433,
      dbMax: 10,
      dbPrepare: true,
      role: "all",
      embedPollMs: 500,
      modelCache: "/h/models",
      modelOffline: false,
      exactMaxRows: 30_000,
      efSearch: 150,
      searchWorkMemMb: 8,
      pruneMinRows: 30_000,
      locateRate: 30,
      ratePerMin: 600,
      authFailPerMin: 60,
      drainMs: 10_000,
      embedThreads: 1,
      cacheMax: 2000,
      cacheTtlMs: 60_000,
      lsnWaitMs: 1000,
      writeTimeoutMs: 30_000,
      metrics: "loopback",
      canaryIntervalMs: 0,
      canaryTargets: [],
    });
    expect(c.auth.modes).toEqual(["none"]);
    expect(c.auth.bind).toBe("127.0.0.1");
    expect(c.databaseUrl).toBeUndefined();
  });

  it("should read every variable", () => {
    const c = loadServerConfig({
      [`${P}DATABASE_URL`]: URL_SECRET,
      [`${P}MIGRATE_DATABASE_URL`]: "postgres://owner@x/k",
      [`${P}APP_ROLE`]: "kapp",
      [`${P}PORT`]: "8080",
      [`${P}DB_MAX`]: "4",
      [`${P}DB_PREPARE`]: "false",
      [`${P}ROLE`]: "embed",
      [`${P}EMBED_POLL_MS`]: "250",
      [`${P}MODEL_CACHE`]: "/cache",
      [`${P}MODEL_PATH`]: "/models",
      [`${P}MODEL_OFFLINE`]: "true",
      [`${P}VECTOR_EXACT_MAX_ROWS`]: "5",
      [`${P}EF_SEARCH`]: "64",
      [`${P}SEARCH_WORK_MEM_MB`]: "0",
      [`${P}PRUNE_MIN_ROWS`]: "0",
      [`${P}LOCATE_RATE`]: "10",
      [`${P}RATE_PER_MIN`]: "0",
      [`${P}AUTH_FAIL_PER_MIN`]: "5",
      [`${P}DRAIN_MS`]: "250",
      [`${P}EMBED_THREADS`]: "2",
      [`${P}CACHE_MAX`]: "0",
      [`${P}CACHE_TTL_MS`]: "5000",
      [`${P}LSN_WAIT_MS`]: "100",
      [`${P}WRITE_TIMEOUT_MS`]: "5000",
      [`${P}METRICS`]: "public",
      [`${P}CANARY_INTERVAL_MS`]: "600000",
      [`${P}CANARY_TARGETS`]: `t1/pid1_${"a".repeat(64)}`,
    });
    expect(c).toMatchObject({
      databaseUrl: URL_SECRET,
      migrateDatabaseUrl: "postgres://owner@x/k",
      appRole: "kapp",
      port: 8080,
      dbMax: 4,
      dbPrepare: false,
      role: "embed",
      embedPollMs: 250,
      modelCache: "/cache",
      modelPath: "/models",
      modelOffline: true,
      exactMaxRows: 5,
      efSearch: 64,
      searchWorkMemMb: 0,
      pruneMinRows: 0,
      locateRate: 10,
      ratePerMin: 0,
      authFailPerMin: 5,
      drainMs: 250,
      embedThreads: 2,
      cacheMax: 0,
      cacheTtlMs: 5000,
      lsnWaitMs: 100,
      writeTimeoutMs: 5000,
      metrics: "public",
      canaryIntervalMs: 600_000,
      canaryTargets: [{ tenantId: "t1", projectId: `pid1_${"a".repeat(64)}` }],
    });
  });

  it("should name the variable and never echo the value on errors", () => {
    const bad: Record<string, string> = {
      PORT: "99999",
      DB_MAX: "zero",
      ROLE: "worker",
      DB_PREPARE: "maybe",
      APP_ROLE: "Robert'); DROP",
    };
    for (const [k, v] of Object.entries(bad)) {
      let msg = "";
      try {
        loadServerConfig({ [`${P}${k}`]: v });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain(`${P}${k}`);
      expect(msg).not.toContain(v);
    }
  });

  it("should require canary targets when the canary interval is on", () => {
    expect(() =>
      loadServerConfig({ [`${P}CANARY_INTERVAL_MS`]: "60000" }),
    ).toThrow(`${P}CANARY_TARGETS`);
    expect(() => loadServerConfig({ [`${P}CANARY_TARGETS`]: "nope" })).toThrow(
      `${P}CANARY_TARGETS`,
    );
  });

  it("should require a database URL for serve without printing it", () => {
    expect(() => requireDatabaseUrl(loadServerConfig({}), "serve")).toThrow(
      `${P}DATABASE_URL`,
    );
    const c = loadServerConfig({ [`${P}DATABASE_URL`]: URL_SECRET });
    expect(requireDatabaseUrl(c, "serve")).toBe(URL_SECRET);
    expect(requireDatabaseUrl(c, "migrate")).toBe(URL_SECRET);
    expect(() => requireDatabaseUrl(loadServerConfig({}), "migrate")).toThrow(
      `${P}MIGRATE_DATABASE_URL`,
    );
  });

  it("should never include the URL in its string form", () => {
    const c = loadServerConfig({ [`${P}DATABASE_URL`]: URL_SECRET });
    expect(JSON.stringify(c)).not.toContain("supersecret");
  });
});

describe("OIDC_SUBJECT_GRANTS_FILE", () => {
  const oidc = {
    [`${P}AUTH`]: "oidc",
    [`${P}OIDC_ISSUER`]: "https://idp.example",
    [`${P}OIDC_AUDIENCE`]: "knowledge",
  };
  const file = (body: unknown) => {
    const dir = mkdtempSync(join(tmpdir(), "cfg-grants-"));
    const p = join(dir, "grants.json");
    writeFileSync(p, JSON.stringify(body));
    return p;
  };

  it("should wire the file into the claim mapping", () => {
    const path = file({
      version: 1,
      subjects: { bot: { tenant: "t1", scopes: ["knowledge:read"] } },
    });
    const c = loadServerConfig({
      ...oidc,
      [`${P}OIDC_SUBJECT_GRANTS_FILE`]: path,
    });
    expect(typeof c.auth.oidc?.mapping.resolveGrants).toBe("function");
    expect(JSON.stringify(c)).not.toContain("knowledge:read");
  });

  it("should leave the mapping alone without the variable", () => {
    const c = loadServerConfig(oidc);
    expect(c.auth.oidc?.mapping.resolveGrants).toBeUndefined();
  });

  it("should refuse the variable without oidc, and a bad file", () => {
    const path = file({ version: 1, subjects: {} });
    expect(() =>
      loadServerConfig({ [`${P}OIDC_SUBJECT_GRANTS_FILE`]: path }),
    ).toThrow(`${P}OIDC_SUBJECT_GRANTS_FILE requires AUTH=oidc`);
    const bad = file({ version: 9 });
    expect(() =>
      loadServerConfig({ ...oidc, [`${P}OIDC_SUBJECT_GRANTS_FILE`]: bad }),
    ).toThrow(bad);
  });
});
