/**
 * The `KnowledgeStorage` contract suite. It runs against the in-memory fake
 * (always) and Postgres (opt-in), so both implementations share one
 * definition of tenant isolation, D11 visibility, dedupe, idempotency,
 * generation and assignment semantics. Every test uses fresh tenant ids, so
 * a shared database needs no cleanup between tests.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { newUuidV7 } from "../../protocol/index.js";
import { runSearchContract } from "./contract-search.js";
import type {
  CreateInput,
  KnowledgeStorage,
  ProjectScope,
  Scope,
} from "./types.js";

export interface ContractFixture {
  storage: KnowledgeStorage;
  dispose(): Promise<void>;
}

export type ContractFactory = () => Promise<ContractFixture>;

export const PID_A = "pid1_" + "a".repeat(64);
export const PID_B = "pid1_" + "c".repeat(64);
const MIN = 60_000;

export function freshTenant(): string {
  return `t_${Math.random().toString(36).slice(2, 10)}`;
}

export function input(over: Partial<CreateInput> = {}): CreateInput {
  return {
    uid: newUuidV7(),
    sessionId: "s1",
    type: "decision",
    title: "Use Bun SQL for Postgres",
    content: "The knowledge server talks to Postgres through Bun.SQL.",
    filePaths: ["src/knowledge/server/storage/pg/storage.ts"],
    tags: ["db"],
    metadata: {},
    timestamp: Date.now(),
    visibility: "team",
    ...over,
  };
}

/** A tenant with project `pid` assigned to `default`, seen as `subject`. */
export async function setupProject(
  s: KnowledgeStorage,
  tenantId: string,
  subject: string,
  pid = PID_A,
): Promise<ProjectScope> {
  const scope: Scope = { tenantId, subject };
  await s.ensureTenant(scope);
  await s.assign(scope, pid, "default");
  return { ...scope, projectId: pid, namespace: "default" };
}

export function as(ps: ProjectScope, subject: string): ProjectScope {
  return { ...ps, subject };
}

export function runStorageContract(
  name: string,
  factory: ContractFactory,
): void {
  describe(`KnowledgeStorage contract: ${name}`, () => {
    let fx: ContractFixture;
    const s = () => fx.storage;
    beforeAll(async () => {
      fx = await factory();
    }, 60_000);
    afterAll(async () => {
      await fx?.dispose();
    }, 60_000);

    describe("tenants and assignments", () => {
      it("should seed the default namespace for every tenant", async () => {
        const scope = { tenantId: freshTenant(), subject: "alice" };
        await s().ensureTenant(scope);
        await s().ensureTenant(scope);
        expect(await s().listNamespaces(scope)).toEqual(["default"]);
      });

      it("should assign once and never move", async () => {
        const scope = { tenantId: freshTenant(), subject: "alice" };
        await s().ensureTenant(scope);
        expect(await s().getAssignment(scope, PID_A)).toBeNull();
        expect(
          await s().assign(scope, PID_A, "default", "github.com/x/y"),
        ).toEqual({ status: "assigned", namespace: "default" });
        expect(await s().assign(scope, PID_A, "other")).toEqual({
          status: "already",
          namespace: "default",
        });
        const map = await s().getAssignments(scope, [PID_A, PID_B]);
        expect([...map.entries()]).toEqual([[PID_A, "default"]]);
      });

      it("should not see another tenant's assignments", async () => {
        const a = { tenantId: freshTenant(), subject: "alice" };
        const b = { tenantId: freshTenant(), subject: "alice" };
        await s().ensureTenant(a);
        await s().ensureTenant(b);
        await s().assign(a, PID_A, "default");
        expect(await s().getAssignment(b, PID_A)).toBeNull();
      });
    });

    describe("writes", () => {
      it("should set author from the scope and keep visibility", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const r = await s().createObservation(
          ps,
          input({ visibility: "private" }),
        );
        if (r.status === "uid_conflict") throw new Error("unexpected");
        expect(r.status).toBe("created");
        expect(r.observation.author).toBe("alice");
        expect(r.observation.visibility).toBe("private");
        expect(r.observation.projectId).toBe(PID_A);
      });

      it("should replay a uid for the same author and refuse it for another", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const body = input();
        const a = await s().createObservation(ps, body);
        const b = await s().createObservation(ps, body);
        if (a.status === "uid_conflict" || b.status === "uid_conflict")
          throw new Error("unexpected");
        expect(b.status).toBe("replayed");
        expect(b.observation.id).toBe(a.observation.id);
        expect((await s().createObservation(as(ps, "bob"), body)).status).toBe(
          "uid_conflict",
        );
        const priv = input({ visibility: "private" });
        await s().createObservation(ps, priv);
        expect((await s().createObservation(as(ps, "bob"), priv)).status).toBe(
          "uid_conflict",
        );
      });

      it("should dedupe auto-captures within the fixed 30-minute window", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const t0 = Date.now() - 2 * 60 * MIN;
        const err = (ts: number) =>
          input({
            type: "error",
            title: "bun test failed",
            content: "1 fail in a.test.ts",
            metadata: { source: "auto-capture" },
            timestamp: ts,
          });
        const first = await s().createObservation(ps, err(t0));
        const again = await s().createObservation(ps, err(t0 + 10 * MIN));
        const later = await s().createObservation(ps, err(t0 + 31 * MIN));
        expect([first.status, again.status, later.status]).toEqual([
          "created",
          "deduped",
          "created",
        ]);
        if (again.status !== "deduped" || first.status !== "created")
          throw new Error("unexpected");
        expect(again.observation.id).toBe(first.observation.id);
        expect(again.observation.occurrences).toBe(2);
      });

      it("should dedupe auto-captured fixes by title within 5 minutes", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const t0 = Date.now() - 60 * MIN;
        const fix = (ts: number, content: string) =>
          input({
            type: "fix",
            title: "Fixed issue in a.ts",
            content,
            metadata: { source: "auto-capture" },
            timestamp: ts,
          });
        expect((await s().createObservation(ps, fix(t0, "one"))).status).toBe(
          "created",
        );
        expect(
          (await s().createObservation(ps, fix(t0 + 2 * MIN, "two"))).status,
        ).toBe("deduped");
      });
    });

    describe("isolation and visibility", () => {
      it("should hide a private row from other subjects everywhere", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const r = await s().createObservation(
          ps,
          input({ visibility: "private", title: "zebra secret" }),
        );
        if (r.status !== "created") throw new Error("unexpected");
        const id = r.observation.id;
        for (const who of ["bob", "admin"]) {
          const other = as(ps, who);
          expect(await s().getObservations(other, [id])).toEqual([]);
          expect(await s().timeline(other, { before: 10, after: 10 })).toEqual(
            [],
          );
          expect((await s().stats(other)).total).toBe(0);
          expect(await s().recent(other, 10)).toEqual([]);
          expect(await s().pendingEmbeddings(other)).toBe(0);
          const c = await s().searchCandidates(other, {
            queryVector: null,
            terms: ["zebra"],
            modelId: "m",
            limit: 50,
          });
          expect(c.fts).toEqual([]);
        }
        expect((await s().getObservations(ps, [id])).length).toBe(1);
        expect((await s().stats(ps)).total).toBe(1);
      });

      it("should isolate tenants and projects", async () => {
        const tenant = freshTenant();
        const a = await setupProject(s(), tenant, "alice");
        const r = await s().createObservation(a, input());
        if (r.status !== "created") throw new Error("unexpected");
        const otherTenant = await setupProject(s(), freshTenant(), "alice");
        const otherProject = await setupProject(s(), tenant, "alice", PID_B);
        for (const ps of [otherTenant, otherProject]) {
          expect(await s().getObservations(ps, [r.observation.id])).toEqual([]);
          expect((await s().stats(ps)).total).toBe(0);
          expect(await s().deleteObservation(ps, r.observation.id)).toBe(
            "not_found",
          );
        }
      });

      it("should let only the author update or delete a private row", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const priv = await s().createObservation(
          ps,
          input({ visibility: "private" }),
        );
        const team = await s().createObservation(ps, input());
        if (priv.status !== "created" || team.status !== "created")
          throw new Error("unexpected");
        const bob = as(ps, "bob");
        expect(
          await s().updateObservation(bob, priv.observation.id, { title: "x" }),
        ).toBe("not_found");
        expect(await s().deleteObservation(bob, priv.observation.id)).toBe(
          "not_found",
        );
        expect(
          await s().updateObservation(bob, team.observation.id, { title: "y" }),
        ).toBe("ok");
        expect(
          await s().updateObservation(ps, priv.observation.id, {
            visibility: "team",
          }),
        ).toBe("ok");
        expect(
          (await s().getObservations(bob, [priv.observation.id])).length,
        ).toBe(1);
        expect(await s().deleteObservation(bob, team.observation.id)).toBe(
          "ok",
        );
      });
    });

    describe("generation and usage", () => {
      it("should bump generation on create/update/delete only", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        expect(await s().generation(ps)).toBe(0);
        const body = input();
        const r = await s().createObservation(ps, body);
        if (r.status !== "created") throw new Error("unexpected");
        expect(await s().generation(ps)).toBe(1);
        await s().createObservation(ps, body); // replay
        expect(await s().generation(ps)).toBe(1);
        expect(
          await s().markUsed(ps, [r.observation.id, r.observation.id]),
        ).toBe(1);
        const [after] = await s().getObservations(ps, [r.observation.id]);
        expect(after!.useCount).toBe(1);
        expect(after!.lastUsedAt).not.toBeNull();
        expect(await s().generation(ps)).toBe(1);
        await s().updateObservation(ps, r.observation.id, { title: "t2" });
        expect(await s().generation(ps)).toBe(2);
        await s().deleteObservation(ps, r.observation.id);
        expect(await s().generation(ps)).toBe(3);
        expect(await s().rowCount(ps)).toBe(0);
      });

      it("should never count a plain read as a use", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const r = await s().createObservation(ps, input());
        if (r.status !== "created") throw new Error("unexpected");
        await s().getObservations(ps, [r.observation.id]);
        const [o] = await s().getObservations(ps, [r.observation.id]);
        expect(o!.useCount).toBe(0);
        expect(o!.lastUsedAt).toBeNull();
      });

      it("should mark only rows the caller can see, and count them", async () => {
        const alice = await setupProject(s(), freshTenant(), "alice");
        const bob = as(alice, "bob");
        const mine = await s().createObservation(
          alice,
          input({ visibility: "private" }),
        );
        const team = await s().createObservation(
          alice,
          input({ title: "team row" }),
        );
        if (mine.status !== "created" || team.status !== "created") {
          throw new Error("unexpected");
        }
        const ids = [mine.observation.id, team.observation.id, 999_999_999];
        expect(await s().markUsed(bob, ids)).toBe(1);
        expect(await s().markUsed(alice, ids)).toBe(2);
        const [p, t] = await s().getObservations(alice, [
          mine.observation.id,
          team.observation.id,
        ]);
        expect(p!.useCount).toBe(1);
        expect(t!.useCount).toBe(2);
        expect(await s().markUsed(alice, [])).toBe(0);
      });

      it("should order the timeline chronologically around an anchor", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        const t0 = Date.now() - 10 * MIN;
        const ids: number[] = [];
        for (let i = 0; i < 5; i++) {
          const r = await s().createObservation(
            ps,
            input({ title: `step ${i}`, timestamp: t0 + i * 1000 }),
          );
          if (r.status !== "created") throw new Error("unexpected");
          ids.push(r.observation.id);
        }
        const around = await s().timeline(ps, {
          anchor: ids[2],
          before: 1,
          after: 1,
        });
        expect(around.map((o) => o.id)).toEqual([ids[1], ids[2], ids[3]]);
        const latest = await s().timeline(ps, { before: 2, after: 0 });
        expect(latest.map((o) => o.id)).toEqual([ids[3], ids[4]]);
      });
    });

    runSearchContract(() => fx.storage);
  });
}
