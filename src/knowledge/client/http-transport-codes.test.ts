/**
 * Phase 6: the transport against Phase 4's error codes and LSN contract,
 * with a scripted fetch (no server).
 */
import { describe, it, expect } from "bun:test";
import { newUuidV7 } from "../protocol/index.js";
import { PID_A, obs } from "../server/testing/app-fixture.js";
import { KnowledgeHttp, KnowledgeHttpError } from "./http.js";

const META = {
  serverVersion: "t",
  protocol: 1,
  embeddingModel: { id: "m", dim: 384, dtype: "q8", modelKey: "m:q8" },
  capabilities: [],
};

interface Seen {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
}

type Reply = {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
};

function scripted(replies: Record<string, Reply[]>) {
  const seen: Seen[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? "GET";
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>),
    );
    seen.push({
      method,
      path: url.pathname,
      headers,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    });
    if (url.pathname === "/v1/meta") return Response.json(META);
    const key = `${method} ${url.pathname}`;
    const queue = replies[key] ?? [];
    const r = queue.length > 1 ? queue.shift()! : queue[0];
    if (!r) return Response.json({ error: "NOT_FOUND" }, { status: 404 });
    return new Response(r.body === undefined ? null : JSON.stringify(r.body), {
      status: r.status,
      headers: { "content-type": "application/json", ...r.headers },
    });
  };
  const http = new KnowledgeHttp(
    { name: "t", url: "http://k.test" },
    () => "alice",
    {
      fetch,
      sleep: async () => {},
      random: () => 0.5,
    },
  );
  return { http, seen };
}

const created = (id: number, lsn?: string): Reply => ({
  status: 201,
  body: { id, uid: newUuidV7(), status: "created" },
  headers: lsn ? { "x-sentinal-lsn": lsn } : {},
});

const OBS_PATH = `/v1/projects/${PID_A}/observations`;
const SEARCH_PATH = `/v1/projects/${PID_A}/search`;

describe("transport: Phase 4 error codes", () => {
  it("should retry a 503 WRITE_TIMEOUT with the same uid until it commits", async () => {
    const { http, seen } = scripted({
      [`POST ${OBS_PATH}`]: [
        { status: 503, body: { error: "WRITE_TIMEOUT" } },
        { status: 503, body: { error: "WRITE_TIMEOUT" } },
        created(7),
      ],
    });
    const body = obs({ uid: newUuidV7() });
    const r = await http.createObservation(PID_A, body);
    expect(r.id).toBe(7);
    const posts = seen.filter((s) => s.method === "POST");
    expect(posts).toHaveLength(3);
    const uids = new Set(posts.map((p) => (p.body as { uid: string }).uid));
    expect(uids).toEqual(new Set([body.uid]));
  });

  it("should surface WRITE_TIMEOUT as a transient coded error when retries run out", async () => {
    const { http } = scripted({
      [`POST ${OBS_PATH}`]: [{ status: 503, body: { error: "WRITE_TIMEOUT" } }],
    });
    const err = await http
      .createObservation(PID_A, obs(), { retries: 0 })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KnowledgeHttpError);
    expect((err as KnowledgeHttpError).code).toBe("WRITE_TIMEOUT");
    expect((err as KnowledgeHttpError).transient).toBe(true);
  });

  it("should retry NOT_CAUGHT_UP once even with retries: 0 and not mark the route down", async () => {
    const { http, seen } = scripted({
      [`POST ${SEARCH_PATH}`]: [
        { status: 503, body: { error: "NOT_CAUGHT_UP" } },
        { status: 200, body: { results: [] } },
      ],
    });
    const r = await http.search(PID_A, { query: "x" }, { retries: 0 });
    expect(r.results).toEqual([]);
    expect(seen.filter((s) => s.path === SEARCH_PATH)).toHaveLength(2);
    expect(http.isDown()).toBe(false);
  });

  it("should back off MODEL_NOT_READY without an immediate retry or marking the route down", async () => {
    const { http, seen } = scripted({
      [`POST ${SEARCH_PATH}`]: [
        { status: 503, body: { error: "MODEL_NOT_READY" } },
      ],
    });
    const err = (await http
      .search(PID_A, { query: "x" }, { retries: 2 })
      .catch((e: unknown) => e)) as KnowledgeHttpError;
    expect(err.code).toBe("MODEL_NOT_READY");
    expect(err.transient).toBe(true);
    expect(seen.filter((s) => s.path === SEARCH_PATH)).toHaveLength(1);
    expect(http.isDown()).toBe(false);
  });
});

describe("transport: read-your-writes", () => {
  it("should send the last write's LSN as x-sentinal-min-lsn on later reads", async () => {
    const { http, seen } = scripted({
      [`POST ${OBS_PATH}`]: [created(1, "0/10"), created(2, "0/9")],
      [`POST ${SEARCH_PATH}`]: [{ status: 200, body: { results: [] } }],
      [`POST /v1/projects/${PID_A}/session-context`]: [
        { status: 200, body: { text: "", items: [] } },
      ],
    });
    await http.search(PID_A, { query: "before" });
    await http.createObservation(PID_A, obs());
    await http.createObservation(PID_A, obs());
    await http.search(PID_A, { query: "after" });
    await http.sessionContext(PID_A, {}).catch(() => {});
    await http.locate([PID_A]).catch(() => {});
    const searches = seen.filter((s) => s.path === SEARCH_PATH);
    expect(searches[0]!.headers["x-sentinal-min-lsn"]).toBeUndefined();
    expect(searches[1]!.headers["x-sentinal-min-lsn"]).toBe("0/10");
    const ctx = seen.find((s) => s.path.endsWith("/session-context"))!;
    expect(ctx.headers["x-sentinal-min-lsn"]).toBe("0/10");
    const loc = seen.find((s) => s.path === "/v1/locate")!;
    expect(loc.headers["x-sentinal-min-lsn"]).toBeUndefined();
    const writes = seen.filter(
      (s) => s.method === "POST" && s.path === OBS_PATH,
    );
    expect(
      writes.every((w) => w.headers["x-sentinal-min-lsn"] === undefined),
    ).toBe(true);
  });
});
