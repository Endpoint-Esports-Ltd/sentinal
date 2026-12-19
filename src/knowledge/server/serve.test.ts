import { describe, expect, it } from "bun:test";
import { newUuidV7 } from "../protocol/index.js";
import { loadServerConfig } from "./config.js";
import { createReadiness, parseBind, roleFetch, startServer } from "./serve.js";
import { createFakeEmbedder } from "./testing/fake-embedder.js";
import { pgTestEnv } from "./testing/pg-harness.js";

describe("parseBind", () => {
  it("should accept a host, host:port and [v6]:port", () => {
    expect(parseBind("127.0.0.1", 7433)).toEqual({
      hostname: "127.0.0.1",
      port: 7433,
    });
    expect(parseBind("0.0.0.0:8080", 7433)).toEqual({
      hostname: "0.0.0.0",
      port: 8080,
    });
    expect(parseBind("[::1]:9000", 7433)).toEqual({
      hostname: "::1",
      port: 9000,
    });
    expect(parseBind("::1", 7433)).toEqual({ hostname: "::1", port: 7433 });
  });
});

describe("roleFetch", () => {
  const inner = async () => new Response("inner");
  it("should serve only health routes on the embed role", async () => {
    const f = roleFetch("embed", inner);
    expect(await (await f(new Request("http://x/healthz"))).text()).toBe(
      "inner",
    );
    expect(await (await f(new Request("http://x/readyz"))).text()).toBe(
      "inner",
    );
    expect(await (await f(new Request("http://x/metrics"))).text()).toBe(
      "inner",
    );
    expect((await f(new Request("http://x/v1/meta"))).status).toBe(404);
  });
  it("should pass everything through on api and all", async () => {
    for (const role of ["api", "all"] as const) {
      const f = roleFetch(role, inner);
      expect(await (await f(new Request("http://x/v1/meta"))).text()).toBe(
        "inner",
      );
    }
  });
});

describe("createReadiness", () => {
  it("should report each failing check and turn ok when all pass", async () => {
    let model = false;
    let db = true;
    const r = createReadiness({
      ping: async () => db,
      migrations: async () => ({ applied: 1, latest: 1 }),
      role: { ok: true },
      modelReady: () => model,
    });
    expect(await r()).toEqual({
      ok: false,
      checks: { db: true, migrations: true, role: true, model: false },
    });
    model = true;
    expect((await r()).ok).toBe(true);
    db = false;
    const down = await r();
    expect(down.ok).toBe(false);
    expect(down.checks.db).toBe(false);
  });

  it("should report the tokens file and fail readiness when it is invalid", async () => {
    let state: { ok: boolean; tokens: number; loadedAt: string | null } = {
      ok: true,
      tokens: 3,
      loadedAt: "2026-12-18T00:00:00.000Z",
    };
    const r = createReadiness({
      ping: async () => true,
      migrations: async () => ({ applied: 2, latest: 2 }),
      role: { ok: true },
      modelReady: () => true,
      tokensFile: () => state,
    });
    const good = await r();
    expect(good.ok).toBe(true);
    expect(good.checks.tokensFile).toEqual(state);
    state = { ok: false, tokens: 0, loadedAt: null };
    const bad = await r();
    expect(bad.ok).toBe(false);
    expect(bad.checks.tokensFile).toEqual({
      ok: false,
      tokens: 0,
      loadedAt: null,
    });
  });

  it("should leave tokensFile out when the tokens mode is not configured", async () => {
    const r = createReadiness({
      ping: async () => true,
      migrations: async () => ({ applied: 2, latest: 2 }),
      role: { ok: true },
      modelReady: () => true,
      tokensFile: () => null,
    });
    const out = await r();
    expect(out.ok).toBe(true);
    expect("tokensFile" in out.checks).toBe(false);
  });

  it("should fail on pending migrations and an unsafe role", async () => {
    const r = createReadiness({
      ping: async () => true,
      migrations: async () => ({ applied: 0, latest: 1 }),
      role: { ok: false },
      modelReady: () => true,
    });
    const out = await r();
    expect(out.ok).toBe(false);
    expect(out.checks).toMatchObject({ migrations: false, role: false });
  });
});

const env = pgTestEnv();
describe.skipIf("skip" in env)("startServer (Postgres)", () => {
  it("should start, become ready, serve /v1 and stop cleanly", async () => {
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    try {
      const { SQL } = await import("bun");
      const owner = new SQL({ url: pg.ownerUrl, max: 1 });
      const { runMigrations } = await import("./storage/pg/migrate.js");
      await runMigrations(owner, { appRole: pg.appRole });
      await owner.close();
      const cfg = loadServerConfig({
        SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: pg.appUrl,
        SENTINAL_KNOWLEDGE_SERVER_PORT: "0",
        SENTINAL_KNOWLEDGE_SERVER_EMBED_POLL_MS: "50",
      });
      const s = await startServer(cfg, {
        version: "test",
        embedder: createFakeEmbedder(),
      });
      try {
        for (let i = 0; i < 50; i++) {
          if ((await fetch(`${s.url}/readyz`)).status === 200) break;
          await Bun.sleep(20);
        }
        expect((await fetch(`${s.url}/readyz`)).status).toBe(200);
        const meta = await fetch(`${s.url}/v1/meta`);
        expect(meta.status).toBe(200);
      } finally {
        await s.stop();
      }
    } finally {
      await pg.dispose();
    }
  }, 60_000);

  it("should run the interval canary when configured and publish its gauges", async () => {
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    try {
      const { SQL } = await import("bun");
      const owner = new SQL({ url: pg.ownerUrl, max: 1 });
      const { runMigrations } = await import("./storage/pg/migrate.js");
      await runMigrations(owner, { appRole: pg.appRole });
      await owner.close();
      const pid = "pid1_" + "b".repeat(64);
      const logs: { level: string; msg: string; fields?: unknown }[] = [];
      const s = await startServer(
        loadServerConfig({
          SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: pg.appUrl,
          SENTINAL_KNOWLEDGE_SERVER_PORT: "0",
          SENTINAL_KNOWLEDGE_SERVER_CANARY_INTERVAL_MS: "50",
          SENTINAL_KNOWLEDGE_SERVER_CANARY_TARGETS: `tc/${pid}`,
        }),
        {
          version: "t",
          embedder: createFakeEmbedder(),
          log: (level, msg, fields) => logs.push({ level, msg, fields }),
        },
      );
      try {
        let text = "";
        for (let i = 0; i < 100; i++) {
          text = await (await fetch(`${s.url}/metrics`)).text();
          if (/^sentinal_recall_canary_pass \d/m.test(text)) break;
          await Bun.sleep(20);
        }
        // The target is not assigned: the canary fails, unlabelled.
        expect(text).toContain("sentinal_recall_canary_pass 0\n");
        expect(text).toContain(
          "sentinal_recall_canary_last_run_timestamp_seconds",
        );
        expect(text).not.toContain(pid);
        const warn = logs.find((l) => l.msg === "recall canary failed");
        expect(warn?.level).toBe("warn");
        expect(JSON.stringify(warn)).not.toContain(pid);
      } finally {
        await s.stop();
      }
    } finally {
      await pg.dispose();
    }
  }, 60_000);

  it("should return a commit LSN and let an in-flight request finish on stop()", async () => {
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    try {
      const { SQL } = await import("bun");
      const owner = new SQL({ url: pg.ownerUrl, max: 1 });
      const { runMigrations } = await import("./storage/pg/migrate.js");
      await runMigrations(owner, { appRole: pg.appRole });
      await owner.close();
      const fake = createFakeEmbedder();
      let open!: () => void;
      const gate = new Promise<void>((r) => (open = r));
      let entered!: () => void;
      const inQuery = new Promise<void>((r) => (entered = r));
      let gated = false;
      const s = await startServer(
        loadServerConfig({
          SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: pg.appUrl,
          SENTINAL_KNOWLEDGE_SERVER_PORT: "0",
          SENTINAL_KNOWLEDGE_SERVER_DRAIN_MS: "5000",
        }),
        {
          version: "t",
          embedder: {
            ...fake,
            async embedQueries(q) {
              if (gated) {
                entered();
                await gate;
              }
              return fake.embedQueries(q);
            },
          },
        },
      );
      let stopped = false;
      try {
        for (let i = 0; i < 50; i++) {
          if ((await fetch(`${s.url}/readyz`)).status === 200) break;
          await Bun.sleep(20);
        }
        const pid = "pid1_" + "a".repeat(64);
        const w = await fetch(`${s.url}/v1/projects/${pid}/observations`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            uid: newUuidV7(),
            sessionId: "s",
            type: "decision",
            title: "drain probe",
            content: "c",
            filePaths: [],
            tags: [],
            metadata: {},
            timestamp: Date.now(),
            visibility: "team",
          }),
        });
        expect(w.status).toBe(201);
        const body = (await w.json()) as { lsn: string };
        expect(body.lsn).toMatch(/^[0-9A-F]+\/[0-9A-F]+$/);
        expect(w.headers.get("x-sentinal-lsn")).toBe(body.lsn);

        gated = true;
        const search = fetch(`${s.url}/v1/projects/${pid}/search`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ query: "drain probe" }),
        });
        await inQuery;
        const stopping = s.stop().then(() => (stopped = true));
        await Bun.sleep(50);
        expect(stopped).toBe(false);
        open();
        const r = await search;
        expect(r.status).toBe(200);
        await stopping;
      } finally {
        open();
        if (!stopped) await s.stop();
      }
    } finally {
      await pg.dispose();
    }
  }, 60_000);

  it("should redact credentials when the model fails to load", async () => {
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    try {
      const { SQL } = await import("bun");
      const owner = new SQL({ url: pg.ownerUrl, max: 1 });
      const { runMigrations } = await import("./storage/pg/migrate.js");
      await runMigrations(owner, { appRole: pg.appRole });
      await owner.close();
      const logs: string[] = [];
      const broken = {
        ...createFakeEmbedder(),
        warmup: async () => {
          throw new Error("download via https://u:hunter2@mirror/model failed");
        },
      };
      const s = await startServer(
        loadServerConfig({
          SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: pg.appUrl,
          SENTINAL_KNOWLEDGE_SERVER_PORT: "0",
        }),
        {
          version: "t",
          embedder: broken,
          log: (_l, m, f) => logs.push(m + JSON.stringify(f ?? {})),
        },
      );
      await s.stop();
      expect(logs.join("\n")).toContain("embedder failed to load");
      expect(logs.join("\n")).not.toContain("hunter2");
    } finally {
      await pg.dispose();
    }
  }, 60_000);

  it("should refuse to serve as a superuser without printing the URL", async () => {
    const pg = await (env as Exclude<typeof env, { skip: string }>).create();
    try {
      const cfg = loadServerConfig({
        SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL: pg.superUrl,
        SENTINAL_KNOWLEDGE_SERVER_PORT: "0",
      });
      let msg = "";
      try {
        await startServer(cfg, {
          version: "t",
          embedder: createFakeEmbedder(),
        });
      } catch (e) {
        msg = (e as Error).message;
      }
      expect(msg).toContain("superuser");
      expect(msg).not.toContain(pg.superUrl);
    } finally {
      await pg.dispose();
    }
  }, 60_000);
});
