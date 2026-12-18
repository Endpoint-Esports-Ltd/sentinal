/**
 * Isolation/security suite (Phase 4 Task 13, approval condition 7): every
 * project-scoped route × every way a caller can be outside the project, and
 * the namespace-scoped admin routes. A caller outside a project gets EXACTLY
 * the response of an id that does not exist (status, headers that matter,
 * body), never 403 — so a 404 reveals nothing — and no response ever names
 * a namespace the caller cannot see. A missing scope inside a visible
 * project is 403. Plus: private rows of another author (team member AND
 * admin), the purge touching private rows only, and the result cache never
 * crossing subjects or generations.
 */
import { describe, expect, it } from "bun:test";
import { createMemoryStorage } from "./storage/memory.js";
import {
  PID_A,
  PID_B,
  PID_C,
  body,
  makeApp,
  obs,
} from "./testing/app-fixture.js";
import {
  OUTSIDERS,
  PID_X,
  ROUTES,
  SECRET,
  buildWorld,
  send,
} from "./testing/isolation-cases.js";
import { newUuidV7 } from "../protocol/index.js";

type Storage = ReturnType<typeof createMemoryStorage>;

async function world() {
  const f = await makeApp();
  f.setEmbedderReady(true);
  return buildWorld(f, f.storage, { drain: true });
}

describe("isolation: project routes", () => {
  for (const route of ROUTES) {
    it(`${route.name}: every outsider gets the unknown-project 404 verbatim`, async () => {
      const f = await world();
      for (const o of OUTSIDERS) {
        if (route.assigns && o.who === "other-tenant") {
          // Project ids are tenant-scoped: this creates t2's own project.
          const before = await body(
            await f.call("GET", `/v1/projects/${PID_A}/stats`, { as: "alice" }),
          );
          const r = await send(f, o.who, route.req(o.pid, 0));
          expect(r.status).toBe(201);
          const after = await body(
            await f.call("GET", `/v1/projects/${PID_A}/stats`, { as: "alice" }),
          );
          expect(after).toEqual(before);
          continue;
        }
        const asked = await send(f, o.who, route.req(o.pid, f.secretId));
        // The baseline: the same caller, a project that exists nowhere
        // (for create, which would assign it: an admin-only caller's 404).
        const base = route.assigns
          ? await send(f, "hcd-admin", route.req(PID_X, f.secretId))
          : await send(f, o.who, route.req(PID_X, f.secretId));
        expect({ case: o.why, ...asked }).toEqual({ case: o.why, ...base });
        expect(asked.status).toBe(404);
        expect(asked.text).not.toContain(SECRET);
        expect(asked.text).not.toContain("secret plan");
      }
    });
  }

  it("unassigned project: reads are the same 404 as an unknown id", async () => {
    const f = await world();
    const unassigned = "pid1_" + "7".repeat(64);
    for (const route of ROUTES.filter((r) => r.needs === "read")) {
      const a = await send(f, "alice", route.req(unassigned, 1));
      const b = await send(f, "alice", route.req(PID_X, 1));
      expect({ route: route.name, ...a }).toEqual({ route: route.name, ...b });
      expect(a.status).toBe(404);
    }
  });

  it("a missing scope inside a visible project is 403", async () => {
    const f = await world();
    for (const route of ROUTES) {
      if (route.needs === "read") continue;
      const who = route.needs === "write" ? "reader" : "alice";
      const r = await send(f, who, route.req(PID_A, f.teamId));
      expect({ route: route.name, status: r.status }).toEqual({
        route: route.name,
        status: 403,
      });
    }
  });

  it("unknown ids inside a visible project are 404 for every id route", async () => {
    const f = await world();
    for (const name of [
      "patch observation",
      "delete observation",
      "share",
      "promote",
    ]) {
      const route = ROUTES.find((r) => r.name === name)!;
      const r = await send(f, "alice", route.req(PID_A, 999_999));
      expect({ name, status: r.status }).toEqual({ name, status: 404 });
    }
  });
});

describe("isolation: namespace-scoped routes", () => {
  it("never names a namespace the caller cannot see", async () => {
    const f = await world();
    const pairs: [string, string, string, unknown?][] = [
      [
        "GET",
        `/v1/admin/namespaces/${SECRET}/projects`,
        `/v1/admin/namespaces/nonexistent/projects`,
      ],
      [
        "PUT",
        `/v1/admin/namespaces/${SECRET}/rules`,
        `/v1/admin/namespaces/nonexistent/rules`,
        { origins: [] },
      ],
      [
        "DELETE",
        `/v1/admin/namespaces/${SECRET}`,
        `/v1/admin/namespaces/nonexistent`,
      ],
      [
        "GET",
        `/v1/namespaces/${SECRET}/notifications`,
        `/v1/namespaces/nonexistent/notifications`,
      ],
      [
        "POST",
        `/v1/namespaces/${SECRET}/notifications`,
        `/v1/namespaces/nonexistent/notifications`,
        { uid: newUuidV7(), type: "warning", title: "x" },
      ],
    ];
    for (const who of ["team-a-admin", "grants", "other-tenant"]) {
      for (const [method, secret, none, b] of pairs) {
        const x = await send(f, who, { method, path: secret, body: b });
        const y = await send(f, who, { method, path: none, body: b });
        expect({
          who,
          method,
          ...x,
          text: x.text.replace(SECRET, "<ns>"),
        }).toEqual({
          who,
          method,
          ...y,
          text: y.text.replace("nonexistent", "<ns>"),
        });
        expect(x.text).not.toContain(SECRET);
      }
    }
    // A namespace admin's lists and audit never show the hidden namespace.
    for (const path of [
      "/v1/admin/namespaces",
      "/v1/admin/audit",
      "/v1/admin/aliases",
    ]) {
      const r = await send(f, "team-a-admin", { method: "GET", path });
      expect(r.text).not.toContain(SECRET);
      expect(r.text).not.toContain(PID_B);
    }
  });

  it("cross-project routes treat forbidden targets like unknown ones", async () => {
    const f = await world();
    const related = async (namespace: string, projectId: string) =>
      body(
        await f.call("POST", "/v1/search/related", {
          as: "grants",
          body: { query: "secret plan", targets: [{ namespace, projectId }] },
        }),
      );
    // Keyed by the caller's own target id; the value must be identical.
    const only = (r: { targets: Record<string, unknown> }) =>
      Object.values(r.targets);
    expect(only(await related(SECRET, PID_B))).toEqual(
      only(await related("nonexistent", PID_X)),
    );
    expect(only(await related("default", PID_C))).toEqual(
      only(await related("default", PID_X)),
    );
    const batch = await body(
      await f.call("POST", "/v1/search/batch", {
        as: "grants",
        body: {
          queries: [
            { projectId: PID_B, query: "secret plan" },
            { projectId: PID_C, query: "secret plan" },
            { projectId: PID_X, query: "secret plan" },
          ],
        },
      }),
    );
    expect(batch.results[0]).toEqual(batch.results[2]);
    expect(batch.results[1]).toEqual(batch.results[2]);
    // Aliasing an id onto a forbidden canonical: same as an unknown one.
    const alias = async (canonicalId: string) => {
      const r = await f.call("POST", "/v1/admin/aliases", {
        as: "team-a-admin",
        body: { aliasId: "pid1_" + "6".repeat(64), canonicalId },
      });
      return { status: r.status, text: await r.text() };
    };
    expect(await alias(PID_B)).toEqual(await alias(PID_X));
  });
});

describe("isolation: D11 private rows", () => {
  it("another author's private row is invisible to a team member AND an admin", async () => {
    const f = await world();
    for (const who of ["bob", "admin"]) {
      const got = await body(
        await f.call(
          "GET",
          `/v1/projects/${PID_A}/observations?ids=${f.privateId},${f.teamId}`,
          { as: who },
        ),
      );
      expect(got.observations.map((o: { id: number }) => o.id)).toEqual([
        f.teamId,
      ]);
      const found = await body(
        await f.call("POST", `/v1/projects/${PID_A}/search`, {
          as: who,
          body: { query: "alpha private note" },
        }),
      );
      expect(found.results.map((x: { id: number }) => x.id)).not.toContain(
        f.privateId,
      );
      const tl = await f.call("GET", `/v1/projects/${PID_A}/timeline`, {
        as: who,
      });
      expect(await tl.text()).not.toContain("alpha private note");
      for (const method of ["PATCH", "DELETE"]) {
        const r = await f.call(
          method,
          `/v1/projects/${PID_A}/observations/${f.privateId}`,
          {
            as: who,
            body: method === "PATCH" ? { title: "x" } : undefined,
          },
        );
        expect({ who, method, status: r.status }).toEqual({
          who,
          method,
          status: 404,
        });
      }
    }
  });

  it("the purge deletes private rows only (count only), team rows stay", async () => {
    const f = await world();
    const r = await body(
      await f.call("POST", `/v1/projects/${PID_A}/admin/purge-private`, {
        as: "admin",
        body: {},
      }),
    );
    expect(r).toEqual({ deleted: 1 });
    const mine = await body(
      await f.call(
        "GET",
        `/v1/projects/${PID_A}/observations?ids=${f.teamId},${f.privateId}`,
        {
          as: "alice",
        },
      ),
    );
    expect(mine.observations.map((o: { id: number }) => o.id)).toEqual([
      f.teamId,
    ]);
  });
});

describe("isolation: result cache", () => {
  it("never serves one subject's results to another", async () => {
    const f = await world();
    const q = { query: "alpha private note" };
    const alice = await body(
      await f.call("POST", `/v1/projects/${PID_A}/search`, {
        as: "alice",
        body: q,
      }),
    );
    expect(alice.results.map((x: { id: number }) => x.id)).toContain(
      f.privateId,
    );
    const bob = await body(
      await f.call("POST", `/v1/projects/${PID_A}/search`, {
        as: "bob",
        body: q,
      }),
    );
    expect(bob.results.map((x: { id: number }) => x.id)).not.toContain(
      f.privateId,
    );
  });

  it("never serves a previous generation's results", async () => {
    const f = await world();
    const q = { query: "gamma fresh" };
    const before = await body(
      await f.call("POST", `/v1/projects/${PID_A}/search`, {
        as: "alice",
        body: q,
      }),
    );
    const created = await body(
      await f.call("POST", `/v1/projects/${PID_A}/observations`, {
        as: "bob",
        body: obs({ title: "gamma fresh row" }),
      }),
    );
    await f.drain();
    const after = await body(
      await f.call("POST", `/v1/projects/${PID_A}/search`, {
        as: "alice",
        body: q,
      }),
    );
    expect(before.results.map((x: { id: number }) => x.id)).not.toContain(
      created.id,
    );
    expect(after.results.map((x: { id: number }) => x.id)).toContain(
      created.id,
    );
  });

  it("a warm cache never outlives a revoked scope", async () => {
    const f = await world();
    const q = { query: "alpha team note" };
    expect(
      (
        await f.call("POST", `/v1/projects/${PID_A}/search`, {
          as: "alice",
          body: q,
        })
      ).status,
    ).toBe(200);
    // The project moves out of the namespaces `grants` may read.
    const s = f.storage as Storage;
    await s.moveProject({ tenantId: "t1", subject: "fixture" }, PID_A, SECRET);
    const r = await f.call("POST", `/v1/projects/${PID_A}/search`, {
      as: "grants",
      body: q,
    });
    expect(r.status).toBe(404);
  });
});
