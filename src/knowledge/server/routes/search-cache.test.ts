import { describe, expect, it } from "bun:test";
import { PID_A, body, makeApp, obs } from "../testing/app-fixture.js";

const P = `/v1/projects/${PID_A}`;

async function setup(opts: { cacheMax?: number } = {}) {
  let calls = 0;
  const fx = await makeApp({
    ...opts,
    wrapStorage: (s) => ({
      ...s,
      searchCandidates: async (...a) => {
        calls++;
        return s.searchCandidates(...a);
      },
    }),
  });
  const search = async (as: string, query = "cache probe") => {
    const r = await fx.call("POST", `${P}/search`, {
      as,
      body: { query, limit: 10 },
    });
    return { status: r.status, body: r.status === 200 ? await body(r) : null };
  };
  const titles = (b: { results: { title: string }[] } | null) =>
    (b?.results ?? []).map((x) => x.title).sort();
  return { ...fx, search, titles, calls: () => calls };
}

describe("search result cache", () => {
  it("should answer a repeated search from the cache", async () => {
    const { call, search, calls } = await setup();
    await call("POST", `${P}/observations`, {
      as: "alice",
      body: obs({ title: "cache probe one" }),
    });
    const a = await search("alice");
    const b = await search("alice");
    expect(b.body).toEqual(a.body);
    expect(calls()).toBe(1);
  });

  it("should miss after a write bumps the generation", async () => {
    const { call, search, titles } = await setup();
    await call("POST", `${P}/observations`, {
      as: "alice",
      body: obs({ title: "cache probe one" }),
    });
    await search("alice");
    await call("POST", `${P}/observations`, {
      as: "alice",
      body: obs({ title: "cache probe two" }),
    });
    expect(titles((await search("alice")).body)).toEqual([
      "cache probe one",
      "cache probe two",
    ]);
  });

  it("should never share entries between subjects", async () => {
    const { call, search, titles } = await setup();
    await call("POST", `${P}/observations`, {
      as: "alice",
      body: obs({ title: "cache probe private", visibility: "private" }),
    });
    expect(titles((await search("alice")).body)).toEqual([
      "cache probe private",
    ]);
    expect(titles((await search("bob")).body)).toEqual([]);
  });

  it("should show a promoted row to another subject at once", async () => {
    const { call, search, titles } = await setup();
    const created = await body(
      await call("POST", `${P}/observations`, {
        as: "alice",
        body: obs({ title: "cache probe private", visibility: "private" }),
      }),
    );
    expect(titles((await search("bob")).body)).toEqual([]);
    await call("POST", `${P}/observations/${created.id}/promote`, {
      as: "alice",
    });
    expect(titles((await search("bob")).body)).toEqual(["cache probe private"]);
  });

  it("should refuse a request whose access was revoked, despite a warm cache", async () => {
    const { call, search, addNamespace } = await setup();
    await call("POST", `${P}/observations`, {
      as: "grants",
      body: obs({ title: "cache probe one" }),
    });
    expect((await search("grants")).status).toBe(200);
    await addNamespace("t1", "secret");
    const moved = await call("POST", `${P}/move`, {
      as: "admin",
      body: { namespace: "secret" },
    });
    expect(moved.status).toBe(200);
    expect((await search("grants")).status).toBe(404);
  });

  it("should be disabled with cacheMax 0", async () => {
    const { call, search, calls } = await setup({ cacheMax: 0 });
    await call("POST", `${P}/observations`, { as: "alice", body: obs() });
    await search("alice");
    await search("alice");
    expect(calls()).toBe(2);
  });
});
