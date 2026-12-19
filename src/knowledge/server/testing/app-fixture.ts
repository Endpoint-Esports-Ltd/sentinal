/**
 * Route-test fixture: the app over the in-memory storage, a fake embedder
 * that becomes "ready" on demand, and fixed principals selected by
 * `Authorization: Bearer <name>`.
 */
import {
  authFailure,
  type Principal,
  type Scope as AuthScope,
} from "../../auth/index.js";
import { newUuidV7, type ObservationCreate } from "../../protocol/index.js";
import { createApp, type AppDeps } from "../app.js";
import { createEmbedQueue } from "../embed/queue.js";
import { createMemoryStorage } from "../storage/memory.js";
import type { ServerStorage } from "../storage/server-types.js";
import { createFakeEmbedder } from "./fake-embedder.js";

export const PID_A = "pid1_" + "a".repeat(64);
export const PID_B = "pid1_" + "b".repeat(64);
export const PID_C = "pid1_" + "c".repeat(64);

const W: AuthScope[] = ["knowledge:read", "knowledge:write"];

export function principal(
  subject: string,
  over: Partial<Principal> = {},
): Principal {
  return {
    tenantId: "t1",
    subject,
    scopes: new Set(W),
    namespaces: "*",
    projects: "*",
    via: "token",
    ...over,
  };
}

export const PRINCIPALS: Record<string, Principal> = {
  alice: principal("alice"),
  bob: principal("bob"),
  admin: principal("admin", {
    scopes: new Set<AuthScope>(["knowledge:admin"]),
  }),
  reader: principal("reader", {
    scopes: new Set<AuthScope>(["knowledge:read"]),
  }),
  narrow: principal("narrow", { projects: new Set([PID_A]) }),
  "outsider-narrow": principal("outsider", { projects: new Set([PID_A]) }),
  grants: principal("grants", {
    scopes: new Set(),
    namespaces: new Set(),
    grants: new Map<string, Set<AuthScope>>([
      ["default", new Set<AuthScope>(["knowledge:write"])],
      ["team-a", new Set<AuthScope>(["knowledge:write"])],
      ["team-b", new Set<AuthScope>(["knowledge:read"])],
    ]),
  }),
  "other-tenant": principal("alice", { tenantId: "t2" }),
  "wild-writer": principal("wild-writer", {
    scopes: new Set(),
    namespaces: new Set(),
    grants: new Map<string, Set<AuthScope>>([
      ["*", new Set<AuthScope>(["knowledge:write"])],
    ]),
  }),
  "hcd-admin": principal("hcd-admin", {
    scopes: new Set(),
    namespaces: new Set(),
    grants: new Map<string, Set<AuthScope>>([
      ["hcd", new Set<AuthScope>(["knowledge:admin"])],
    ]),
  }),
  "team-a-admin": principal("team-a-admin", {
    scopes: new Set(),
    namespaces: new Set(),
    grants: new Map<string, Set<AuthScope>>([
      ["team-a", new Set<AuthScope>(["knowledge:admin"])],
      ["default", new Set<AuthScope>(["knowledge:write"])],
    ]),
  }),
};

export function obs(over: Record<string, unknown> = {}): ObservationCreate {
  return {
    uid: newUuidV7(),
    sessionId: "s1",
    type: "decision",
    title: "a decision",
    content: "some content",
    filePaths: [],
    tags: [],
    metadata: {},
    timestamp: Date.now(),
    visibility: "team",
    ...over,
  } as ObservationCreate;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function body(res: Response): Promise<any> {
  return JSON.parse(await res.text());
}

export interface CallOptions {
  as?: string;
  body?: unknown;
  /** A raw (non-JSON) request body. */
  raw?: string;
  headers?: Record<string, string>;
  /** Remote address the app sees (default none). */
  ip?: string;
}

export interface FixtureOptions extends Partial<AppDeps["config"]> {
  readiness?: AppDeps["readiness"];
  log?: AppDeps["log"];
  storageOverride?: Partial<ServerStorage>;
  /** Wrap the app's storage (e.g. to count calls); the fixture's `storage` stays the inner one. */
  wrapStorage?: (s: ServerStorage) => ServerStorage;
  wal?: AppDeps["wal"];
}

export async function makeApp(opts: FixtureOptions = {}) {
  const memory = createMemoryStorage();
  const merged: ServerStorage = { ...memory, ...opts.storageOverride };
  const storage = opts.wrapStorage ? opts.wrapStorage(merged) : merged;
  const fake = createFakeEmbedder();
  let ready = false;
  let wakes = 0;
  const queue = createEmbedQueue({ storage: memory, embedder: fake });
  const app = createApp({
    storage,
    embedder: () => (ready ? fake : null),
    authenticate: async (req) => {
      const m = /^Bearer (.+)$/.exec(req.headers.get("authorization") ?? "");
      const p = m ? PRINCIPALS[m[1]!] : undefined;
      return p ?? authFailure("no such test principal");
    },
    readiness: opts.readiness ?? (async () => ({ ok: true, checks: {} })),
    queue: { wake: () => void wakes++ },
    wal: opts.wal,
    config: {
      serverVersion: "test",
      exactMaxRows: 30_000,
      locateRatePerMin: opts.locateRatePerMin ?? 60,
      cacheMax: opts.cacheMax,
      cacheTtlMs: opts.cacheTtlMs,
      ratePerMin: opts.ratePerMin,
      authFailPerMin: opts.authFailPerMin,
      lsnWaitMs: opts.lsnWaitMs,
      writeTimeoutMs: opts.writeTimeoutMs,
      metricsMode: opts.metricsMode,
      model: {
        id: fake.id,
        dim: fake.dim,
        dtype: fake.dtype,
        modelKey: fake.modelKey,
      },
    },
    log: opts.log,
  });
  const call = (method: string, path: string, o: CallOptions = {}) => {
    const headers: Record<string, string> = { ...o.headers };
    if (o.as) headers.authorization = `Bearer ${o.as}`;
    let reqBody: string | undefined;
    if (o.raw !== undefined) reqBody = o.raw;
    else if (o.body !== undefined) reqBody = JSON.stringify(o.body);
    if (reqBody !== undefined) headers["content-type"] = "application/json";
    return app.fetch(
      new Request(`http://knowledge.test${path}`, {
        method,
        headers,
        body: reqBody,
      }),
      o.ip ? { requestIP: () => ({ address: o.ip! }) } : undefined,
    );
  };
  return {
    app,
    call,
    storage: memory,
    /** Set D9 rules directly (as an admin route would). */
    setRules: async (
      ns: string,
      rules: { projectIds?: string[]; origins?: string[] },
      tenantId = "t1",
    ) => {
      await memory.ensureTenant({ tenantId, subject: "fixture" });
      memory.addNamespace(tenantId, ns);
      await memory.setRules({ tenantId, subject: "fixture" }, ns, {
        projectIds: rules.projectIds ?? [],
        origins: rules.origins ?? [],
      });
    },
    addNamespace: async (tenantId: string, name: string) => {
      await memory.ensureTenant({ tenantId, subject: "fixture" });
      memory.addNamespace(tenantId, name);
    },
    setEmbedderReady: (v: boolean) => {
      ready = v;
    },
    drain: () => queue.drainOnce(),
    woke: () => wakes,
  };
}
