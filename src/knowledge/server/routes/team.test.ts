import { describe, expect, it } from "bun:test";
import { PID_A, body, makeApp, obs } from "../testing/app-fixture.js";

const P = `/v1/projects/${PID_A}`;

async function create(
  call: Awaited<ReturnType<typeof makeApp>>["call"],
  as: string,
  over: Record<string, unknown> = {},
): Promise<number> {
  const r = await call("POST", `${P}/observations`, { as, body: obs(over) });
  return (await body(r)).id;
}

describe("team routes", () => {
  it("should let a teammate set shared on a team row", async () => {
    const { call } = await makeApp();
    const id = await create(call, "alice");
    const r = await call("POST", `${P}/observations/${id}/share`, {
      as: "bob",
      body: { shared: true },
    });
    expect(await body(r)).toEqual({ id, status: "updated" });
    expect(
      (
        await call("POST", `${P}/observations/${id}/share`, {
          as: "reader",
          body: { shared: false },
        })
      ).status,
    ).toBe(403);
  });

  it("should 404 sharing another author's private row", async () => {
    const { call } = await makeApp();
    const id = await create(call, "alice", { visibility: "private" });
    const r = await call("POST", `${P}/observations/${id}/share`, {
      as: "bob",
      body: { shared: true },
    });
    expect(r.status).toBe(404);
  });

  it("should promote only the author's private row", async () => {
    const { call } = await makeApp();
    const id = await create(call, "alice", { visibility: "private" });
    expect(
      (await call("POST", `${P}/observations/${id}/promote`, { as: "bob" }))
        .status,
    ).toBe(404);
    const ok = await call("POST", `${P}/observations/${id}/promote`, {
      as: "alice",
    });
    expect(await body(ok)).toEqual({ id, status: "updated" });
    expect(
      (await call("POST", `${P}/observations/${id}/promote`, { as: "bob" }))
        .status,
    ).toBe(403);
  });

  it("should filter the timeline by author", async () => {
    const { call } = await makeApp();
    await create(call, "alice");
    await create(call, "bob");
    const t = await body(
      await call("GET", `${P}/timeline?author=bob`, { as: "alice" }),
    );
    expect(t.observations.map((o: { author: string }) => o.author)).toEqual([
      "bob",
    ]);
  });
});
