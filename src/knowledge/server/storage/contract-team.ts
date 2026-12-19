/**
 * Contract suite for D11 team behaviour (Phase 4): team-only dedupe with
 * `authors`, the curated `shared` flag, private → team promotion (manual
 * and use-time auto-promotion), the timeline author filter, maintenance
 * (decay/prune/stats) and the compliance purge of private rows.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type {
  ServerContractFactory,
  ServerContractFixture,
} from "./contract-admin.js";
import { as, freshTenant, input, setupProject } from "./contract.js";
import type { CreateResult } from "./types.js";

const DAY = 86_400_000;
const keyed = (k: string, over = {}) =>
  input({ metadata: { dedupeKey: k }, ...over });

/** The created/deduped row id (throws on a uid conflict). */
function idOf(r: CreateResult): number {
  if (r.status === "uid_conflict") throw new Error("unexpected uid conflict");
  return r.observation.id;
}

export function runTeamContract(
  name: string,
  factory: ServerContractFactory,
): void {
  describe(`Team storage contract: ${name}`, () => {
    let fx: ServerContractFixture;
    const s = () => fx.storage;
    beforeAll(async () => {
      fx = await factory();
    }, 60_000);
    afterAll(async () => {
      await fx?.dispose();
    }, 60_000);
    const priv = { visibility: "private" as const };

    describe("dedupe", () => {
      it("should merge a teammate's identical team write and record both authors", async () => {
        const alice = await setupProject(s(), freshTenant(), "alice");
        const bob = as(alice, "bob");
        const a = idOf(await s().createObservation(alice, keyed("k")));
        const gen = await s().generation(alice);
        const b = await s().createObservation(bob, keyed("k"));
        expect(b.status).toBe("deduped");
        expect(idOf(b)).toBe(a);
        expect(await s().generation(alice)).toBeGreaterThan(gen);
        await s().createObservation(bob, keyed("k"));
        expect(await s().observationAuthors(alice, a)).toEqual([
          "alice",
          "bob",
        ]);
      });

      it("should never merge across visibility or into another author's private row", async () => {
        const alice = await setupProject(s(), freshTenant(), "alice");
        const bob = as(alice, "bob");
        const status = async (ps: typeof alice, k: string, o = {}) =>
          (await s().createObservation(ps, keyed(k, o))).status;
        await status(alice, "t");
        expect(await status(bob, "t", priv)).toBe("created");
        await status(alice, "p", priv);
        expect(await status(alice, "p")).toBe("created");
        expect(await status(alice, "p", priv)).toBe("deduped");
        expect(await status(bob, "p", priv)).toBe("created");
      });
    });

    describe("share and promote", () => {
      it("should let any team member set shared on a team row", async () => {
        const alice = await setupProject(s(), freshTenant(), "alice");
        const bob = as(alice, "bob");
        const id = idOf(await s().createObservation(alice, input()));
        const gen = await s().generation(alice);
        expect(await s().setShared(bob, id, true)).toBe("updated");
        expect(await s().generation(alice)).toBeGreaterThan(gen);
        expect(await s().setShared(bob, id, true)).toBe("unchanged");
        const [o] = await s().getObservations(alice, [id]);
        expect(o!.shared).toBe(true);
        const p = idOf(await s().createObservation(alice, input(priv)));
        expect(await s().setShared(bob, p, true)).toBe("not_found");
      });

      it("should promote only the author's private row, with an audit entry", async () => {
        const alice = await setupProject(s(), freshTenant(), "alice");
        const bob = as(alice, "bob");
        const id = idOf(await s().createObservation(alice, input(priv)));
        expect(await s().promote(bob, id)).toBe("not_found");
        expect(await s().promote(alice, id)).toBe("updated");
        expect(await s().promote(alice, id)).toBe("unchanged");
        expect(await s().promote(bob, id)).toBe("forbidden");
        const [o] = await s().getObservations(bob, [id]);
        expect(o!.visibility).toBe("team");
        const audit = await s().listAudit(alice, {
          limit: 10,
          namespaces: "*",
        });
        expect(audit.map((e) => e.action)).toContain("observation.promote");
      });

      it("should auto-promote at the author's own use count when the namespace opts in", async () => {
        const alice = await setupProject(s(), freshTenant(), "alice");
        const bob = as(alice, "bob");
        await s().setRules(alice, "default", {
          projectIds: [],
          origins: [],
          autoPromoteThreshold: 2,
        });
        const id = idOf(await s().createObservation(alice, input(priv)));
        await s().getObservations(alice, [id], { markUsed: true });
        expect(await s().getObservations(bob, [id])).toEqual([]);
        // A teammate's use never counts: bob cannot even see the row.
        await s().getObservations(bob, [id], { markUsed: true });
        expect(await s().getObservations(bob, [id])).toEqual([]);
        await s().getObservations(alice, [id], { markUsed: true });
        await s().getObservations(alice, [id], { markUsed: true });
        const [o] = await s().getObservations(bob, [id]);
        expect(o!.visibility).toBe("team");
        const audit = await s().listAudit(alice, {
          limit: 20,
          namespaces: "*",
        });
        expect(
          audit.filter((e) => e.action === "observation.promote"),
        ).toHaveLength(1);
      });

      it("should never auto-promote when the namespace has no threshold", async () => {
        const alice = await setupProject(s(), freshTenant(), "alice");
        const id = idOf(await s().createObservation(alice, input(priv)));
        for (let i = 0; i < 5; i++) {
          await s().getObservations(alice, [id], { markUsed: true });
        }
        const [o] = await s().getObservations(alice, [id]);
        expect(o!.visibility).toBe("private");
      });
    });

    it("should filter the timeline by author", async () => {
      const alice = await setupProject(s(), freshTenant(), "alice");
      const bob = as(alice, "bob");
      await s().createObservation(alice, input());
      await s().createObservation(bob, input());
      const t = await s().timeline(alice, {
        before: 10,
        after: 10,
        author: "bob",
      });
      expect(t.map((x) => x.author)).toEqual(["bob"]);
    });

    describe("maintenance", () => {
      it("should decay visible rows by age and type, never others' private rows", async () => {
        const admin = await setupProject(s(), freshTenant(), "admin");
        const bob = as(admin, "bob");
        const old = { type: "fix" as const, timestamp: Date.now() - 90 * DAY };
        const team = idOf(await s().createObservation(bob, input(old)));
        const own = idOf(
          await s().createObservation(bob, input({ ...old, ...priv })),
        );
        const dry = await s().maintain(admin, {
          action: "decay",
          dryRun: true,
        });
        expect(dry.affected).toBe(1);
        expect((await s().maintain(admin, { action: "decay" })).affected).toBe(
          1,
        );
        const [t] = await s().getObservations(bob, [team]);
        const [p] = await s().getObservations(bob, [own]);
        expect(t!.qualityScore).toBeCloseTo(Math.pow(0.8, 3), 2);
        expect(p!.qualityScore).toBe(1);
      });

      it("should prune low-quality non-shared visible rows and report stats", async () => {
        const admin = await setupProject(s(), freshTenant(), "admin");
        const bob = as(admin, "bob");
        const low = { qualityScore: 0.05 };
        await s().createObservation(bob, input(low));
        await s().createObservation(bob, input({ ...low, shared: true }));
        await s().createObservation(bob, input({ ...low, ...priv }));
        await s().createObservation(bob, input({ qualityScore: 0.9 }));
        const stats = await s().maintain(admin, { action: "stats" });
        expect(stats.stats!.total).toBe(3);
        expect(stats.stats!.byType).toEqual({ decision: 3 });
        const dry = await s().maintain(admin, {
          action: "prune",
          dryRun: true,
        });
        expect(dry.affected).toBe(1);
        expect((await s().maintain(admin, { action: "prune" })).affected).toBe(
          1,
        );
        expect((await s().stats(bob)).total).toBe(3);
      });
    });

    describe("purge", () => {
      it("should delete private rows only, filtered, and leave them unreadable", async () => {
        const admin = await setupProject(s(), freshTenant(), "admin");
        const bob = as(admin, "bob");
        const carol = as(admin, "carol");
        const b1 = idOf(await s().createObservation(bob, input(priv)));
        await s().createObservation(bob, input(priv));
        await s().createObservation(carol, input(priv));
        const team = idOf(await s().createObservation(bob, input()));
        // The purge right never widens admin reads (D11).
        expect(await s().getObservations(admin, [b1])).toEqual([]);
        expect((await s().stats(admin)).total).toBe(1);
        expect(await s().purgePrivate(admin, { ids: [b1, team] })).toBe(1);
        expect(await s().getObservations(admin, [b1])).toEqual([]);
        expect(await s().purgePrivate(admin, { author: "bob" })).toBe(1);
        expect((await s().stats(bob)).total).toBe(1);
        expect((await s().stats(carol)).total).toBe(2);
        expect(await s().purgePrivate(admin, { before: 0 })).toBe(0);
        expect(await s().purgePrivate(admin, {})).toBe(1);
        expect((await s().stats(carol)).total).toBe(1);
        const audit = await s().listAudit(admin, {
          limit: 10,
          namespaces: "*",
        });
        const purges = audit.filter((e) => e.action === "observation.purge");
        expect(purges.length).toBe(3);
        expect(
          purges.every(
            (e) => Object.keys(e.target).sort().join() === "count,projectId",
          ),
        ).toBe(true);
      });

      it("should not reach another tenant's private rows", async () => {
        const a = await setupProject(s(), freshTenant(), "admin");
        const b = await setupProject(s(), freshTenant(), "bob");
        await s().createObservation(b, input(priv));
        expect(await s().purgePrivate(a, {})).toBe(0);
        expect((await s().stats(b)).total).toBe(1);
      });
    });
  });
}
