import { describe, expect, it } from "bun:test";
import { PID_A, PID_B, body, makeApp, obs } from "../testing/app-fixture.js";

const P = `/v1/projects/${PID_A}`;

async function seeded() {
  const fx = await makeApp();
  await fx.call("POST", `${P}/observations`, {
    as: "alice",
    body: obs({
      title: "sidecar socket retry",
      filePaths: ["src/sidecar/client.ts"],
    }),
  });
  await fx.call("POST", `${P}/observations`, {
    as: "alice",
    body: obs({ title: "worktree slot pool" }),
  });
  return fx;
}

describe("search", () => {
  it("should search a project (FTS-only before the model is ready)", async () => {
    const { call } = await seeded();
    const r = await body(
      await call("POST", `${P}/search`, {
        as: "bob",
        body: { query: "sidecar retry" },
      }),
    );
    expect(r.results[0].title).toBe("sidecar socket retry");
    expect(typeof r.results[0].score).toBe("number");
  });

  it("should use vectors once the embedder is ready", async () => {
    const fx = await seeded();
    fx.setEmbedderReady(true);
    await fx.drain();
    const r = await body(
      await fx.call("POST", `${P}/search`, {
        as: "bob",
        body: { query: "slot pool" },
      }),
    );
    expect(r.degraded).toBeUndefined();
    expect(r.results[0].title).toBe("worktree slot pool");
  });

  it("should run a batch, with per-query errors for unreadable projects", async () => {
    const { call } = await seeded();
    const r = await body(
      await call("POST", "/v1/search/batch", {
        as: "alice",
        body: {
          queries: [
            { projectId: PID_A, query: "worktree" },
            { projectId: PID_B, query: "worktree" },
          ],
        },
      }),
    );
    expect(r.results[0].results[0].title).toBe("worktree slot pool");
    expect(r.results[1]).toEqual({ error: "PROJECT_NOT_FOUND" });
  });

  it("should reject a batch of 9", async () => {
    const { call } = await seeded();
    const queries = Array.from({ length: 9 }, () => ({
      projectId: PID_A,
      query: "x",
    }));
    expect(
      (
        await call("POST", "/v1/search/batch", {
          as: "alice",
          body: { queries },
        })
      ).status,
    ).toBe(400);
  });
});

describe("context", () => {
  it("should render a context index for a query", async () => {
    const { call } = await seeded();
    const r = await body(
      await call("GET", `${P}/context?query=sidecar`, { as: "alice" }),
    );
    expect(r.text).toContain("sidecar socket retry");
    expect(r.items.length).toBeGreaterThan(0);
  });
});

describe("session-context", () => {
  const req = {
    branch: "feat/sidecar-retry",
    changedFiles: ["src/sidecar/client.ts"],
  };

  it("should 304 on the same inputs and 200 on different ones", async () => {
    const { call } = await seeded();
    const r1 = await call("POST", `${P}/session-context`, {
      as: "alice",
      body: req,
    });
    expect(r1.status).toBe(200);
    const etag = r1.headers.get("etag")!;
    expect(etag).toMatch(/^W\/"gen-2-[0-9a-f]{16}-\d{8}"$/);
    const b1 = await body(r1);
    expect(b1.text).toContain("sidecar socket retry");
    const r2 = await call("POST", `${P}/session-context`, {
      as: "alice",
      body: req,
      headers: { "if-none-match": etag },
    });
    expect(r2.status).toBe(304);
    expect(await r2.text()).toBe("");
    const r3 = await call("POST", `${P}/session-context`, {
      as: "alice",
      body: { ...req, query: "other" },
      headers: { "if-none-match": etag },
    });
    expect(r3.status).toBe(200);
    const r4 = await call("POST", `${P}/session-context`, {
      as: "bob",
      body: req,
      headers: { "if-none-match": etag },
    });
    expect(r4.status).toBe(200);
  });

  it("should change the ETag when a write bumps the generation or vectors arrive", async () => {
    const fx = await seeded();
    const e1 = (
      await fx.call("POST", `${P}/session-context`, { as: "alice", body: req })
    ).headers.get("etag");
    fx.setEmbedderReady(true);
    const e2 = (
      await fx.call("POST", `${P}/session-context`, { as: "alice", body: req })
    ).headers.get("etag");
    expect(e2).not.toBe(e1);
    await fx.drain();
    const e3 = (
      await fx.call("POST", `${P}/session-context`, { as: "alice", body: req })
    ).headers.get("etag");
    expect(e3).not.toBe(e2);
    await fx.call("POST", `${P}/observations`, { as: "alice", body: obs() });
    const e4 = (
      await fx.call("POST", `${P}/session-context`, { as: "alice", body: req })
    ).headers.get("etag");
    expect(e4).toMatch(/^W\/"gen-3-/);
  });
});
