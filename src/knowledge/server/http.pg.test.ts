/**
 * Opt-in end to end: `Bun.serve` + the app + Postgres (app role, RLS) +
 * OIDC JWTs from the loopback fake IdP. Tenant A writes; tenant B gets the
 * 404; search finds the row through FTS at once and through vectors after
 * the queue drains.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { SQL } from "bun";
import {
  ZITADEL_ROLES_CLAIM,
  ZITADEL_TENANT_CLAIM,
  createAuthenticator,
} from "../auth/index.js";
import {
  generateSigningKey,
  signJwt,
  startFakeIdp,
  type FakeIdp,
  type SigningKey,
} from "../auth/fake-idp.js";
import { newUuidV7 } from "../protocol/index.js";
import { createApp } from "./app.js";
import { createEmbedQueue } from "./embed/queue.js";
import { runMigrations } from "./storage/pg/migrate.js";
import { createPgStorage } from "./storage/pg/storage.js";
import { body } from "./testing/app-fixture.js";
import { createFakeEmbedder } from "./testing/fake-embedder.js";
import { pgTestEnv, type PgTestEnv } from "./testing/pg-harness.js";

const env = pgTestEnv();
const skip = "skip" in env;
const AUD = "knowledge-api";
const PID = "pid1_" + "d".repeat(64);

describe.skipIf(skip)("knowledge server over HTTP + Postgres", () => {
  let pg: PgTestEnv;
  let app: SQL;
  let idp: FakeIdp;
  let key: SigningKey;
  let server: ReturnType<typeof Bun.serve>;
  let drain: () => Promise<number>;

  beforeAll(async () => {
    pg = await (env as Exclude<typeof env, { skip: string }>).create();
    const owner = new SQL({ url: pg.ownerUrl, max: 1 });
    await runMigrations(owner, { appRole: pg.appRole });
    await owner.close();
    app = new SQL({ url: pg.appUrl, max: 4 });
    key = await generateSigningKey("ES256", "k1");
    idp = startFakeIdp({ keys: [key] });
    const embedder = createFakeEmbedder();
    const storage = createPgStorage(app, {
      exactMaxRows: 30_000,
      efSearch: 100,
      modelId: embedder.modelKey,
    });
    const queue = createEmbedQueue({ storage, embedder });
    drain = () => queue.drainOnce();
    const auth = createAuthenticator({
      modes: ["oidc"],
      oidc: { issuer: idp.issuer, audience: AUD, jwksCooldownMs: 0 },
    });
    const http = createApp({
      storage,
      embedder: () => embedder,
      authenticate: (req, ctx) => auth.authenticate(req, ctx),
      readiness: async () => ({ ok: true, checks: {} }),
      queue,
      config: {
        serverVersion: "test",
        exactMaxRows: 30_000,
        locateRatePerMin: 60,
        model: {
          id: embedder.id,
          dim: embedder.dim,
          dtype: embedder.dtype,
          modelKey: embedder.modelKey,
        },
      },
    });
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => http.fetch(req, srv),
    });
  }, 60_000);

  afterAll(async () => {
    server?.stop(true);
    idp?.stop();
    await app?.close();
    await pg?.dispose();
  }, 60_000);

  const token = (org: string, sub: string) =>
    signJwt(key, {
      iss: idp.issuer,
      aud: AUD,
      sub,
      exp: Math.floor(Date.now() / 1000) + 300,
      [ZITADEL_TENANT_CLAIM]: org,
      [ZITADEL_ROLES_CLAIM]: { "knowledge:default:write": { [org]: "x" } },
    });

  async function call(
    method: string,
    path: string,
    jwt: string,
    body?: unknown,
  ) {
    return fetch(`http://127.0.0.1:${server.port}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${jwt}`,
        "content-type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  it("should write as tenant A, hide it from tenant B, and search FTS then vectors", async () => {
    const a = await token("org-a", "user-a");
    const b = await token("org-b", "user-b");
    const created = await call("POST", `/v1/projects/${PID}/observations`, a, {
      uid: newUuidV7(),
      sessionId: "s",
      type: "decision",
      title: "readSidecarPort falls back to HTTP",
      content: "When the unix socket is missing the client uses the port file.",
      timestamp: Date.now(),
      visibility: "team",
    });
    expect(created.status).toBe(201);
    const stats = await call("GET", `/v1/projects/${PID}/stats`, b);
    expect(stats.status).toBe(404);
    expect(await stats.text()).toBe('{"error":"PROJECT_NOT_FOUND"}');

    const fts = await body(
      await call("POST", `/v1/projects/${PID}/search`, a, {
        query: "readSidecarPort",
      }),
    );
    expect(fts.results.length).toBe(1);
    expect(
      (await body(await call("GET", `/v1/projects/${PID}/stats`, a)))
        .pendingEmbeddings,
    ).toBe(1);

    expect(await drain()).toBeGreaterThanOrEqual(1);
    const st = await body(await call("GET", `/v1/projects/${PID}/stats`, a));
    expect(st.pendingEmbeddings).toBe(0);
    // Identifier parts with no FTS hit on the whole token still rank via vectors.
    const vec = await body(
      await call("POST", `/v1/projects/${PID}/search`, a, {
        query: "sidecar port fallback",
      }),
    );
    expect(vec.degraded).toBeUndefined();
    expect(vec.results[0].title).toBe("readSidecarPort falls back to HTTP");
  });
});
