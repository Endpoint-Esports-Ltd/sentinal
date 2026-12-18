/**
 * Contract suite for `SpecStorage` and `NotificationStorage` (Phase 4):
 * idempotent spec snapshots, uid-keyed events, per-subject notification
 * read state. Runs against the in-memory fake and Postgres (opt-in).
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { newUuidV7 } from "../../protocol/index.js";
import type { SpecSnapshot } from "../../protocol/server-specs.js";
import type {
  ServerContractFactory,
  ServerContractFixture,
} from "./contract-admin.js";
import { PID_B, as, freshTenant, setupProject } from "./contract.js";

const snap = (over: Partial<SpecSnapshot> = {}): SpecSnapshot => ({
  title: "Plan",
  status: "PENDING",
  tasks: [{ position: 0, title: "T1", status: "pending" }],
  ...over,
});

const note = (title = "hi") => ({
  uid: newUuidV7(),
  type: "warning" as const,
  title,
});

export function runSpecsContract(
  name: string,
  factory: ServerContractFactory,
): void {
  describe(`Spec/Notification storage contract: ${name}`, () => {
    let fx: ServerContractFixture;
    const s = () => fx.storage;
    beforeAll(async () => {
      fx = await factory();
    }, 60_000);
    afterAll(async () => {
      await fx?.dispose();
    }, 60_000);

    describe("specs", () => {
      it("should upsert idempotently and bump the generation only on change", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        expect(await s().upsertSpec(ps, "plan-a", snap())).toBe("created");
        const g1 = await s().generation(ps);
        expect(await s().upsertSpec(ps, "plan-a", snap())).toBe("unchanged");
        expect(await s().generation(ps)).toBe(g1);
        expect(
          await s().upsertSpec(ps, "plan-a", snap({ status: "COMPLETE" })),
        ).toBe("updated");
        expect(await s().generation(ps)).toBeGreaterThan(g1);
        const got = await s().getSpec(ps, "plan-a");
        expect(got).toMatchObject({
          slug: "plan-a",
          title: "Plan",
          status: "COMPLETE",
          tasks: [{ position: 0, title: "T1", status: "pending" }],
        });
        expect((await s().listSpecs(ps)).map((x) => x.slug)).toEqual([
          "plan-a",
        ]);
        expect(await s().getSpec(ps, "nope")).toBeNull();
      });

      it("should keep specs per project and per tenant", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const other = await setupProject(s(), freshTenant(), "alice");
        await s().assign(ps, PID_B, "default");
        await s().upsertSpec(ps, "same", snap());
        expect(
          await s().getSpec({ ...ps, projectId: PID_B }, "same"),
        ).toBeNull();
        expect(await s().getSpec(other, "same")).toBeNull();
        // Team-visible: another member sees the spec.
        expect(await s().getSpec(as(ps, "bob"), "same")).not.toBeNull();
      });

      it("should append events once per uid and page newest first", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().upsertSpec(ps, "p", snap());
        const e1 = {
          uid: newUuidV7(),
          type: "task.done",
          at: 1000,
          payload: { n: 1 },
        };
        const e2 = { uid: newUuidV7(), type: "task.done", at: 2000 };
        expect(await s().appendSpecEvents(ps, "p", [e1, e2])).toEqual({
          inserted: 2,
          duplicates: 0,
        });
        expect(await s().appendSpecEvents(ps, "p", [e1])).toEqual({
          inserted: 0,
          duplicates: 1,
        });
        const all = await s().specEvents(ps, "p", { limit: 10 });
        expect(all.map((e) => e.uid)).toEqual([e2.uid, e1.uid]);
        expect(all[1]!.payload).toEqual({ n: 1 });
        expect(all[0]!.payload).toEqual({});
        const older = await s().specEvents(ps, "p", {
          limit: 10,
          before: 2000,
        });
        expect(older.map((e) => e.uid)).toEqual([e1.uid]);
      });
    });

    describe("notifications", () => {
      const at = (ns: string, projectId: string | null) => ({
        namespace: ns,
        projectId,
      });
      /** A create that must have succeeded (narrows away `uid_conflict`). */
      const mk = async (
        ...a: Parameters<ServerContractFixture["storage"]["createNotification"]>
      ) => {
        const r = await s().createNotification(...a);
        if (r.status === "uid_conflict") throw new Error("uid_conflict");
        return r;
      };

      it("should create idempotently by uid", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const n = note();
        const a = await mk(ps, at("default", ps.projectId), n);
        expect(a.status).toBe("created");
        const b = await mk(ps, at("default", ps.projectId), n);
        expect(b).toEqual({ id: a.id, status: "replayed" });
      });

      it("should refuse a uid already used for another target", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().assign(ps, PID_B, "default");
        const n = note();
        await mk(ps, at("default", ps.projectId), n);
        expect(
          await s().createNotification(ps, at("default", PID_B), n),
        ).toEqual({ status: "uid_conflict" });
        expect(
          await s().createNotification(ps, at("default", null), n),
        ).toEqual({ status: "uid_conflict" });
      });

      it("should mark only rows of allowed projects (and global rows)", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().assign(ps, PID_B, "default");
        const own = await mk(ps, at("default", ps.projectId), note("own"));
        const sib = await mk(ps, at("default", PID_B), note("sib"));
        const g = await mk(ps, at("default", null), note("global"));
        expect(
          await s().markRead(
            ps,
            [own.id, sib.id, g.id],
            new Set(["default"]),
            new Set([ps.projectId]),
          ),
        ).toBe(2);
        expect(await s().markRead(ps, [sib.id], "*", "*")).toBe(1);
      });

      it("should list project rows plus namespace-global rows, unread per subject", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().assign(ps, PID_B, "default");
        await s().createNamespace(ps, "other");
        const p = await mk(ps, at("default", ps.projectId), note("project"));
        await mk(ps, at("default", null), note("global"));
        await mk(ps, at("default", PID_B), note("sib"));
        await mk(ps, at("other", null), note("other-ns"));
        const titles = async (sub: string) =>
          (
            await s().listNotifications(as(ps, sub), {
              unread: true,
              limit: 50,
            })
          )
            .map((x) => x.title)
            .sort();
        expect(await titles("alice")).toEqual(["global", "project"]);
        expect(await s().markRead(ps, [p.id], new Set(["default"]))).toBe(1);
        expect(await titles("alice")).toEqual(["global"]);
        expect(await titles("bob")).toEqual(["global", "project"]);
        const all = await s().listNotifications(ps, {
          unread: false,
          limit: 50,
        });
        expect(all.find((x) => x.id === p.id)?.read).toBe(true);
        expect(all.find((x) => x.title === "global")).toMatchObject({
          projectId: null,
          namespace: "default",
          author: "alice",
          type: "warning",
          message: null,
        });
      });

      it("should list a namespace's global rows only", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().createNamespace(ps, "other");
        const g = await mk(ps, at("default", null), note("global"));
        await mk(ps, at("default", ps.projectId), note());
        await mk(ps, at("other", null), note("o"));
        const list = await s().listNamespaceNotifications(ps, "default", {
          unread: true,
          limit: 50,
        });
        expect(list.map((x) => x.title)).toEqual(["global"]);
        await s().markRead(ps, [g.id], "*");
        expect(
          await s().listNamespaceNotifications(ps, "default", {
            unread: true,
            limit: 50,
          }),
        ).toEqual([]);
      });

      it("should mark read only within the caller's readable namespaces", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().createNamespace(ps, "secret");
        const hidden = await mk(ps, at("secret", null), note());
        const bob = as(ps, "bob");
        expect(await s().markRead(bob, [hidden.id], new Set(["default"]))).toBe(
          0,
        );
        expect(await s().markRead(bob, [hidden.id], "*")).toBe(1);
        // Re-marking is a no-op.
        expect(await s().markRead(bob, [hidden.id], "*")).toBe(0);
      });

      it("should not reach another tenant's notifications", async () => {
        const a = await setupProject(s(), freshTenant(), "alice");
        const b = await setupProject(s(), freshTenant(), "alice");
        const n = await mk(a, at("default", null), note());
        expect(
          await s().listNotifications(b, { unread: false, limit: 50 }),
        ).toEqual([]);
        expect(await s().markRead(b, [n.id], "*")).toBe(0);
      });
    });
  });
}
