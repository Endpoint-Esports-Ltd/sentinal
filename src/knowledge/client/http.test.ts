import { describe, it, expect } from "bun:test";
import { newUuidV7 } from "../protocol/index.js";
import { PID_A, obs } from "../server/testing/app-fixture.js";
import { fakeServer } from "./fake-server.js";
import {
  KnowledgeHttp,
  KnowledgeHttpError,
  clearHttpRegistry,
  httpFor,
} from "./http.js";

const SERVER = { name: "team", url: "http://k.test" };

async function client(bearer: string | null = "alice", over = {}) {
  const s = await fakeServer();
  const sleeps: number[] = [];
  const http = new KnowledgeHttp(SERVER, () => bearer, {
    fetch: s.fetch,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    random: () => 0.5,
    ...over,
  });
  return { s, http, sleeps };
}

describe("KnowledgeHttp", () => {
  it("should read meta and accept protocol 1", async () => {
    const { http } = await client();
    const m = await http.meta();
    expect(m.protocol).toBe(1);
    await http.ensureCompatible();
  });

  it("should create, replay and fetch an observation with the author", async () => {
    const { http } = await client();
    const o = obs({ uid: newUuidV7() });
    const r1 = await http.createObservation(PID_A, o);
    expect(r1.status).toBe("created");
    const r2 = await http.createObservation(PID_A, o);
    expect(r2.status).toBe("replayed");
    const got = await http.getObservations(PID_A, [r1.id]);
    expect(got[0]!.author).toBe("alice");
  });

  it("should search, locate and patch/delete", async () => {
    const { http } = await client();
    const r = await http.createObservation(
      PID_A,
      obs({ title: "sqlite vec loader", content: "load vec0 extension" }),
    );
    const found = await http.search(PID_A, { query: "vec0 extension" });
    expect(found.results.map((x) => x.id)).toContain(r.id);
    const loc = await http.locate([PID_A]);
    expect(loc.results[PID_A]).toEqual({ namespace: "default" });
    await http.patchObservation(PID_A, r.id, { title: "renamed" });
    expect((await http.getObservations(PID_A, [r.id]))[0]!.title).toBe(
      "renamed",
    );
    await http.deleteObservation(PID_A, r.id);
    expect(await http.getObservations(PID_A, [r.id])).toEqual([]);
  });

  it("should read the timeline as index rows around an anchor", async () => {
    const { http } = await client();
    const a = await http.createObservation(
      PID_A,
      obs({ uid: newUuidV7(), title: "first", timestamp: 1 }),
    );
    await http.createObservation(
      PID_A,
      obs({ uid: newUuidV7(), title: "second", timestamp: 2 }),
    );
    const rows = await http.timeline(PID_A, {
      anchor: a.id,
      before: 1,
      after: 1,
    });
    expect(rows.map((r) => r.title)).toEqual(["first", "second"]);
    expect(rows[0]!.author).toBe("alice");
  });

  it("should answer 304 for an unchanged session context", async () => {
    const { http } = await client();
    await http.createObservation(PID_A, obs());
    const first = await http.sessionContext(PID_A, { changedFiles: [] });
    expect(first.status).toBe(200);
    if (first.status !== 200) throw new Error("unreachable");
    expect(first.etag).toBeTruthy();
    const second = await http.sessionContext(
      PID_A,
      { changedFiles: [] },
      first.etag,
    );
    expect(second.status).toBe(304);
  });

  it("should send gzip accept and the bearer", async () => {
    const seen: Headers[] = [];
    const s = await fakeServer();
    const http = new KnowledgeHttp(SERVER, () => "alice", {
      fetch: async (u, i) => {
        seen.push(new Headers(i?.headers));
        return s.fetch(u, i);
      },
    });
    await http.meta();
    expect(seen[0]!.get("accept-encoding")).toContain("gzip");
    expect(seen[0]!.get("authorization")).toBe("Bearer alice");
  });

  it("should retry 503 with jittered backoff and create once", async () => {
    const { s, http, sleeps } = await client();
    await http.ensureCompatible();
    s.failNext(503, 503);
    const r = await http.createObservation(PID_A, obs());
    expect(r.status).toBe("created");
    expect(sleeps).toHaveLength(2);
    expect(sleeps[1]!).toBeGreaterThan(sleeps[0]!);
  });

  it("should not retry a 401 and report UNAUTHORIZED", async () => {
    const { s, http } = await client("nobody");
    const before = s.calls.length;
    const err = await http.meta().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(KnowledgeHttpError);
    expect((err as KnowledgeHttpError).status).toBe(401);
    expect(s.calls.length - before).toBe(1);
  });

  it("should time out", async () => {
    const http = new KnowledgeHttp(SERVER, () => "alice", {
      fetch: () => new Promise<Response>(() => {}),
      sleep: async () => {},
    });
    const err = (await http
      .meta({ timeoutMs: 20, retries: 0 })
      .catch((e: unknown) => e)) as KnowledgeHttpError;
    expect(err.code).toBe("TIMEOUT");
  });

  it("should reject an incompatible protocol", async () => {
    const http = new KnowledgeHttp(SERVER, () => "alice", {
      fetch: async () =>
        Response.json({
          serverVersion: "x",
          protocol: 2,
          embeddingModel: { id: "m", dim: 1, dtype: "q8", modelKey: "k" },
          capabilities: [],
        }),
    });
    const err = (await http
      .ensureCompatible()
      .catch((e: unknown) => e)) as KnowledgeHttpError;
    expect(err.code).toBe("INCOMPATIBLE");
  });

  it("should map error bodies including writableNamespaces", async () => {
    const http = new KnowledgeHttp(SERVER, () => "alice", {
      fetch: async (u) =>
        String(u).endsWith("/v1/meta")
          ? (await fakeServer()).fetch(u, {
              headers: { authorization: "Bearer alice" },
            })
          : Response.json(
              { error: "PROJECT_UNASSIGNED", writableNamespaces: ["a", "b"] },
              { status: 409 },
            ),
    });
    const err = (await http
      .createObservation(PID_A, obs())
      .catch((e: unknown) => e)) as KnowledgeHttpError;
    expect(err.code).toBe("PROJECT_UNASSIGNED");
    expect(err.writableNamespaces).toEqual(["a", "b"]);
  });

  it("should never put the bearer into an error message", async () => {
    const http = new KnowledgeHttp(SERVER, () => "Bearer-SECRET-123", {
      fetch: async () => {
        throw new Error("boom Authorization: Bearer SECRET-123");
      },
      sleep: async () => {},
    });
    const err = (await http
      .meta({ retries: 0 })
      .catch((e: unknown) => e)) as Error;
    expect(err.message).not.toContain("SECRET-123");
  });

  it("should mark the route down after a network failure and call onReconnect on recovery", async () => {
    let now = 1000;
    const { s, http } = await client("alice", { now: () => now });
    await http.ensureCompatible();
    let reconnects = 0;
    http.onReconnect(() => reconnects++);
    s.setDown(true);
    await http.locate([PID_A], { retries: 0 }).catch(() => {});
    expect(http.isDown()).toBe(true);
    // Skips the network while down…
    const calls = s.calls.length;
    await http.locate([PID_A]).catch(() => {});
    expect(s.calls.length).toBe(calls);
    // …unless forced (the drainer probes).
    s.setDown(false);
    await http.locate([PID_A], { force: true });
    expect(http.isDown()).toBe(false);
    expect(reconnects).toBe(1);
    now += 1;
  });

  it("should keep one instance per route", () => {
    clearHttpRegistry();
    const a = httpFor(SERVER, () => null);
    expect(httpFor(SERVER, () => null)).toBe(a);
    expect(httpFor({ ...SERVER, name: "other" }, () => null)).not.toBe(a);
    expect(httpFor({ ...SERVER, url: "http://k2.test" }, () => null)).not.toBe(
      a,
    );
  });
});
