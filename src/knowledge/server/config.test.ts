import { describe, expect, it } from "bun:test";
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
      locateRate: 30,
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
      [`${P}LOCATE_RATE`]: "10",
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
      locateRate: 10,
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
