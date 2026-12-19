import { describe, expect, it } from "bun:test";
import { newUuidV7 } from "../../protocol/index.js";
import { PID_A, PID_B, body, makeApp, obs } from "../testing/app-fixture.js";

const P = (pid = PID_A) => `/v1/projects/${pid}`;

describe("observation routes", () => {
  it("should create (201), replay (200) and refuse another author's uid (409)", async () => {
    const { call, woke } = await makeApp();
    const o = obs();
    const r1 = await call("POST", `${P()}/observations`, {
      as: "alice",
      body: o,
    });
    expect(r1.status).toBe(201);
    const b1 = await body(r1);
    expect(b1.status).toBe("created");
    expect(woke()).toBe(1);
    const r2 = await call("POST", `${P()}/observations`, {
      as: "alice",
      body: o,
    });
    expect(r2.status).toBe(200);
    expect((await body(r2)).status).toBe("replayed");
    const r3 = await call("POST", `${P()}/observations`, {
      as: "bob",
      body: o,
    });
    expect(r3.status).toBe(409);
    expect((await body(r3)).error).toBe("UID_CONFLICT");
  });

  it("should answer 503 WRITE_TIMEOUT when a write does not finish in time", async () => {
    // Task 15 load: a few writes on a `--role all` replica never returned;
    // the client must get a retryable answer (the uid makes the retry safe).
    const never = () => new Promise<never>(() => {});
    const stuckStore = await makeApp({
      writeTimeoutMs: 30,
      storageOverride: { createObservation: never },
    });
    const r1 = await stuckStore.call("POST", `${P()}/observations`, {
      as: "alice",
      body: obs(),
    });
    expect(r1.status).toBe(503);
    expect((await body(r1)).error).toBe("WRITE_TIMEOUT");
    const stuckLsn = await makeApp({
      writeTimeoutMs: 30,
      wal: { currentLsn: never, replayLsn: never } as never,
    });
    const r2 = await stuckLsn.call("POST", `${P()}/observations`, {
      as: "alice",
      body: obs(),
    });
    expect(r2.status).toBe(503);
  });

  it("should bound every write route, not only create (PATCH, DELETE)", async () => {
    const never = () => new Promise<never>(() => {});
    const a = await makeApp({ writeTimeoutMs: 30 });
    const created = await body(
      await a.call("POST", `${P()}/observations`, { as: "alice", body: obs() }),
    );
    const stuck = await makeApp({
      writeTimeoutMs: 30,
      storageOverride: { updateObservation: never, deleteObservation: never },
    });
    const c = await body(
      await stuck.call("POST", `${P()}/observations`, {
        as: "alice",
        body: obs(),
      }),
    );
    const patch = await stuck.call("PATCH", `${P()}/observations/${c.id}`, {
      as: "alice",
      body: { title: "t2" },
    });
    expect(patch.status).toBe(503);
    expect((await body(patch)).error).toBe("WRITE_TIMEOUT");
    const del = await stuck.call("DELETE", `${P()}/observations/${c.id}`, {
      as: "alice",
    });
    expect(del.status).toBe(503);
    expect(created.status).toBe("created");
  });

  it("should take author from the principal, never the body", async () => {
    const { call } = await makeApp();
    const bad = await call("POST", `${P()}/observations`, {
      as: "alice",
      body: { ...obs(), author: "mallory" },
    });
    expect(bad.status).toBe(400);
    const ok = await call("POST", `${P()}/observations`, {
      as: "alice",
      body: obs(),
    });
    const { id } = await body(ok);
    const got = await body(
      await call("GET", `${P()}/observations?ids=${id}`, { as: "alice" }),
    );
    expect(got.observations[0].author).toBe("alice");
  });

  it("should require visibility", async () => {
    const { call } = await makeApp();
    const { visibility: _v, ...rest } = obs();
    const r = await call("POST", `${P()}/observations`, {
      as: "alice",
      body: rest,
    });
    expect(r.status).toBe(400);
  });

  it("should hide a private observation from others, admins included", async () => {
    const { call } = await makeApp();
    await call("POST", `${P()}/observations`, {
      as: "alice",
      body: obs({ title: "team note" }),
    });
    const r = await call("POST", `${P()}/observations`, {
      as: "alice",
      body: obs({ visibility: "private", title: "zebra private" }),
    });
    const { id } = await body(r);
    for (const who of ["bob", "admin"]) {
      const got = await body(
        await call("GET", `${P()}/observations?ids=${id}`, { as: who }),
      );
      expect(got.observations).toEqual([]);
      const tl = await body(await call("GET", `${P()}/timeline`, { as: who }));
      expect(tl.observations.map((o: { id: number }) => o.id)).not.toContain(
        id,
      );
      const st = await body(await call("GET", `${P()}/stats`, { as: who }));
      expect(st.total).toBe(1);
      const s = await body(
        await call("POST", `${P()}/search`, {
          as: who,
          body: { query: "zebra" },
        }),
      );
      expect(s.results).toEqual([]);
      const ctx = await body(
        await call("GET", `${P()}/context?query=zebra`, { as: who }),
      );
      expect(ctx.text).not.toContain("zebra");
    }
    expect(
      (await body(await call("GET", `${P()}/stats`, { as: "alice" }))).total,
    ).toBe(2);
  });

  it("should patch and delete, with 404 for hidden rows", async () => {
    const { call } = await makeApp();
    const { id } = await body(
      await call("POST", `${P()}/observations`, {
        as: "alice",
        body: obs({ visibility: "private" }),
      }),
    );
    const url = `${P()}/observations/${id}`;
    expect(
      (await call("PATCH", url, { as: "bob", body: { title: "x" } })).status,
    ).toBe(404);
    expect((await call("DELETE", url, { as: "bob" })).status).toBe(404);
    expect((await call("PATCH", url, { as: "alice", body: {} })).status).toBe(
      400,
    );
    expect(
      (await call("PATCH", url, { as: "alice", body: { title: "new" } }))
        .status,
    ).toBe(200);
    expect((await call("DELETE", url, { as: "alice" })).status).toBe(204);
    expect((await call("DELETE", url, { as: "alice" })).status).toBe(404);
  });

  it("should refuse a visibility change by a non-author with 403", async () => {
    const { call } = await makeApp();
    const { id } = await body(
      await call("POST", `${P()}/observations`, { as: "alice", body: obs() }),
    );
    const r = await call("PATCH", `${P()}/observations/${id}`, {
      as: "bob",
      body: { visibility: "private" },
    });
    expect(r.status).toBe(403);
  });

  it("should cap ids at 100", async () => {
    const { call } = await makeApp();
    await call("POST", `${P()}/observations`, { as: "alice", body: obs() });
    const ids = Array.from({ length: 101 }, (_, i) => i + 1).join(",");
    expect(
      (await call("GET", `${P()}/observations?ids=${ids}`, { as: "alice" }))
        .status,
    ).toBe(400);
  });

  it("should give unknown and forbidden projects the same 404", async () => {
    const { call } = await makeApp();
    await call("POST", `${P(PID_B)}/observations`, {
      as: "alice",
      body: obs(),
    });
    const unknown = await call("GET", `${P("pid1_" + "9".repeat(64))}/stats`, {
      as: "narrow",
    });
    const forbidden = await call("GET", `${P(PID_B)}/stats`, { as: "narrow" });
    const malformed = await call("GET", `/v1/projects/nope/stats`, {
      as: "narrow",
    });
    for (const r of [unknown, forbidden, malformed]) expect(r.status).toBe(404);
    const texts = await Promise.all(
      [unknown, forbidden, malformed].map((r) => r.text()),
    );
    expect(new Set(texts).size).toBe(1);
    const w1 = await call("POST", `${P(PID_B)}/observations`, {
      as: "narrow",
      body: obs(),
    });
    const w2 = await call(
      "POST",
      `${P("pid1_" + "8".repeat(64))}/observations`,
      {
        as: "outsider-narrow",
        body: obs(),
      },
    );
    expect([w1.status, w2.status]).toEqual([404, 404]);
    expect(await w1.text()).toBe(texts[0]!);
    expect(await w2.text()).toBe(texts[0]!);
  });

  it("should answer a scope-only denial with 403", async () => {
    const { call } = await makeApp();
    await call("POST", `${P()}/observations`, { as: "alice", body: obs() });
    const r = await call("POST", `${P()}/observations`, {
      as: "reader",
      body: obs(),
    });
    expect(r.status).toBe(403);
    expect((await call("GET", `${P()}/stats`, { as: "reader" })).status).toBe(
      200,
    );
  });

  it("should not let another tenant see the project", async () => {
    const { call } = await makeApp();
    await call("POST", `${P()}/observations`, { as: "alice", body: obs() });
    expect(
      (await call("GET", `${P()}/stats`, { as: "other-tenant" })).status,
    ).toBe(404);
  });

  it("should order the timeline around an anchor", async () => {
    const { call } = await makeApp();
    const ids: number[] = [];
    for (let i = 0; i < 4; i++) {
      const r = await call("POST", `${P()}/observations`, {
        as: "alice",
        body: obs({ uid: newUuidV7(), timestamp: 1000 + i }),
      });
      ids.push((await body(r)).id);
    }
    const tl = await body(
      await call("GET", `${P()}/timeline?anchor=${ids[1]}&before=1&after=1`, {
        as: "alice",
      }),
    );
    expect(tl.observations.map((o: { id: number }) => o.id)).toEqual(
      ids.slice(0, 3),
    );
  });

  describe("usage", () => {
    async function created(
      call: Awaited<ReturnType<typeof makeApp>>["call"],
      over: Record<string, unknown> = {},
    ): Promise<number> {
      const r = await call("POST", `${P()}/observations`, {
        as: "alice",
        body: obs(over),
      });
      return (await body(r)).id;
    }
    const useCount = async (
      call: Awaited<ReturnType<typeof makeApp>>["call"],
      id: number,
    ) =>
      (
        await body(
          await call("GET", `${P()}/observations?ids=${id}`, { as: "alice" }),
        )
      ).observations[0].useCount;

    it("should mark visible hits used and count them", async () => {
      const { call } = await makeApp();
      const id = await created(call);
      const r = await call("POST", `${P()}/usage`, {
        as: "alice",
        body: { ids: [id] },
      });
      expect(r.status).toBe(200);
      expect(await body(r)).toEqual({ marked: 1 });
      expect(await useCount(call, id)).toBe(1);
    });

    it("should never count a plain read", async () => {
      const { call } = await makeApp();
      const id = await created(call);
      await call("GET", `${P()}/observations?ids=${id}`, { as: "alice" });
      expect(await useCount(call, id)).toBe(0);
    });

    it("should not mark or count another author's private row", async () => {
      const { call } = await makeApp();
      const id = await created(call, { visibility: "private" });
      const r = await call("POST", `${P()}/usage`, {
        as: "bob",
        body: { ids: [id, 987_654_321] },
      });
      expect(await body(r)).toEqual({ marked: 0 });
      expect(await useCount(call, id)).toBe(0);
    });

    it("should allow a read-only token and validate the body", async () => {
      const { call } = await makeApp();
      const id = await created(call);
      const ok = await call("POST", `${P()}/usage`, {
        as: "reader",
        body: { ids: [id] },
      });
      expect(await body(ok)).toEqual({ marked: 1 });
      const tooMany = Array.from({ length: 101 }, (_, i) => i + 1);
      for (const b of [{ ids: tooMany }, { ids: [] }, { ids: [1], x: 1 }]) {
        const r = await call("POST", `${P()}/usage`, { as: "alice", body: b });
        expect(r.status).toBe(400);
      }
    });

    it("should answer 404 for a project the caller cannot see", async () => {
      const { call } = await makeApp();
      const r = await call("POST", `${P(PID_B)}/usage`, {
        as: "alice",
        body: { ids: [1] },
      });
      expect(r.status).toBe(404);
    });
  });
});
