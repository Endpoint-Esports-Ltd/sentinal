/**
 * Contract suite for `AdminStorage` (Phase 4): namespaces, auto-assignment
 * rules, assignment listing and moves, one-hop aliases and the audit log.
 * Runs against the in-memory fake (always) and Postgres (opt-in), like
 * `runStorageContract`. Fresh tenant ids per test, so no cleanup is needed.
 */
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { PID_A, PID_B, freshTenant, input, setupProject } from "./contract.js";
import type { ServerStorage } from "./server-types.js";

export const PID_C = "pid1_" + "d".repeat(64);

export interface ServerContractFixture {
  storage: ServerStorage;
  dispose(): Promise<void>;
}

export type ServerContractFactory = () => Promise<ServerContractFixture>;

export function runAdminContract(
  name: string,
  factory: ServerContractFactory,
): void {
  describe(`AdminStorage contract: ${name}`, () => {
    let fx: ServerContractFixture;
    const s = () => fx.storage;
    beforeAll(async () => {
      fx = await factory();
    }, 60_000);
    afterAll(async () => {
      await fx?.dispose();
    }, 60_000);

    const tenant = async (subject = "admin") => {
      const scope = { tenantId: freshTenant(), subject };
      await s().ensureTenant(scope);
      return scope;
    };

    describe("namespaces", () => {
      it("should create, list with counts, and refuse duplicates", async () => {
        const scope = await tenant();
        expect(await s().createNamespace(scope, "hcd")).toBe("created");
        expect(await s().createNamespace(scope, "hcd")).toBe("exists");
        await s().assign(scope, PID_A, "hcd");
        const info = await s().namespaceInfo(scope);
        expect(info.map((n) => [n.name, n.projects])).toEqual([
          ["default", 0],
          ["hcd", 1],
        ]);
        expect(await s().listNamespaces(scope)).toEqual(["default", "hcd"]);
      });

      it("should delete only empty, non-default namespaces", async () => {
        const scope = await tenant();
        await s().createNamespace(scope, "a");
        await s().createNamespace(scope, "b");
        await s().assign(scope, PID_A, "a");
        expect(await s().deleteNamespace(scope, "a")).toBe("not_empty");
        expect(await s().deleteNamespace(scope, "b")).toBe("deleted");
        expect(await s().deleteNamespace(scope, "b")).toBe("not_found");
        expect(await s().deleteNamespace(scope, "default")).toBe("protected");
        expect(await s().listNamespaces(scope)).toEqual(["a", "default"]);
      });

      it("should not see another tenant's namespaces", async () => {
        const a = await tenant();
        const b = await tenant();
        await s().createNamespace(a, "secret");
        expect(await s().listNamespaces(b)).toEqual(["default"]);
        expect(await s().deleteNamespace(b, "secret")).toBe("not_found");
      });
    });

    describe("rules", () => {
      it("should store and replace rules per namespace", async () => {
        const scope = await tenant();
        await s().createNamespace(scope, "hcd");
        expect(
          await s().setRules(scope, "hcd", {
            projectIds: [PID_A],
            origins: ["github.com/hcd/*"],
            autoPromoteThreshold: 3,
          }),
        ).toBe("ok");
        expect(
          await s().setRules(scope, "nope", { projectIds: [], origins: [] }),
        ).toBe("not_found");
        let rules = await s().getRules(scope);
        expect(rules.get("hcd")).toEqual({
          projectIds: [PID_A],
          origins: ["github.com/hcd/*"],
          autoPromoteThreshold: 3,
        });
        await s().setRules(scope, "hcd", { projectIds: [], origins: [] });
        rules = await s().getRules(scope);
        expect(rules.get("hcd")).toEqual({
          projectIds: [],
          origins: [],
          autoPromoteThreshold: null,
        });
        const info = await s().namespaceInfo(scope);
        expect(info.find((n) => n.name === "hcd")?.rules?.projectIds).toEqual(
          [],
        );
      });
    });

    describe("assignments and moves", () => {
      it("should list assignments of one namespace with display names", async () => {
        const scope = await tenant("alice");
        await s().createNamespace(scope, "hcd");
        await s().assign(scope, PID_A, "hcd", "github.com/hcd/a");
        await s().assign(scope, PID_B, "default");
        const list = await s().listAssignments(scope, "hcd");
        expect(list).toHaveLength(1);
        expect(list[0]).toMatchObject({
          projectId: PID_A,
          namespace: "hcd",
          displayName: "github.com/hcd/a",
          assignedBy: "alice",
        });
      });

      it("should move with a one-row update and bump the generation", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().createObservation(ps, input());
        await s().createNamespace(ps, "hcd");
        const gen = await s().generation(ps);
        expect(await s().moveProject(ps, PID_A, "hcd")).toEqual({
          status: "moved",
          from: "default",
        });
        expect(await s().getAssignment(ps, PID_A)).toBe("hcd");
        expect(await s().generation(ps)).toBeGreaterThan(gen);
        expect(await s().moveProject(ps, PID_A, "hcd")).toEqual({
          status: "unchanged",
          from: "hcd",
        });
        expect(await s().moveProject(ps, PID_B, "hcd")).toEqual({
          status: "not_found",
        });
        expect(await s().moveProject(ps, PID_A, "missing")).toEqual({
          status: "no_namespace",
        });
        // Data stays keyed by the project: still readable after the move.
        const moved = { ...ps, namespace: "hcd" };
        expect((await s().stats(moved)).total).toBe(1);
      });
    });

    describe("aliases", () => {
      it("should bump the canonical's generation on alias add", async () => {
        const ps = await setupProject(s(), freshTenant(), "alice");
        await s().createObservation(ps, input());
        const gen = await s().generation(ps);
        expect(await s().addAlias(ps, PID_B, PID_A)).toBe("created");
        expect(await s().generation(ps)).toBeGreaterThan(gen);
      });

      it("should add a one-hop alias and resolve it", async () => {
        const scope = await tenant();
        await s().assign(scope, PID_A, "default");
        expect(await s().addAlias(scope, PID_B, PID_A)).toBe("created");
        expect(await s().addAlias(scope, PID_B, PID_A)).toBe("exists");
        const map = await s().resolveAliases(scope, [PID_A, PID_B, PID_C]);
        expect([...map.entries()]).toEqual([[PID_B, PID_A]]);
        const list = await s().listAliases(scope);
        expect(list.map((a) => [a.aliasId, a.canonicalId])).toEqual([
          [PID_B, PID_A],
        ]);
      });

      it("should refuse aliases that would hide data or chain", async () => {
        const scope = await tenant();
        await s().assign(scope, PID_A, "default");
        await s().assign(scope, PID_B, "default");
        // Alias id already has an assignment (data may exist under it).
        expect(await s().addAlias(scope, PID_B, PID_A)).toBe("conflict");
        // Canonical unassigned.
        expect(await s().addAlias(scope, PID_C, "pid1_" + "e".repeat(64))).toBe(
          "conflict",
        );
        // Chains: canonical is itself an alias / alias already canonical.
        expect(await s().addAlias(scope, PID_C, PID_A)).toBe("created");
        const F = "pid1_" + "f".repeat(64);
        expect(await s().addAlias(scope, F, PID_C)).toBe("conflict");
        // Re-pointing an alias elsewhere is a conflict, not a silent move.
        expect(await s().addAlias(scope, PID_C, PID_B)).toBe("conflict");
      });

      it("should not resolve another tenant's alias", async () => {
        const a = await tenant();
        const b = await tenant();
        await s().assign(a, PID_A, "default");
        await s().addAlias(a, PID_B, PID_A);
        expect((await s().resolveAliases(b, [PID_B])).size).toBe(0);
      });
    });

    describe("audit", () => {
      it("should audit every admin mutation with its actor and namespace", async () => {
        const scope = await tenant("ops");
        await s().createNamespace(scope, "hcd");
        await s().setRules(scope, "hcd", { projectIds: [], origins: [] });
        await s().assign(scope, PID_A, "default");
        await s().moveProject(scope, PID_A, "hcd");
        await s().addAlias(scope, PID_B, PID_A);
        await s().deleteNamespace(scope, "default");
        const entries = await s().listAudit(scope, {
          limit: 50,
          namespaces: "*",
        });
        expect(entries.map((e) => e.action).sort()).toEqual([
          "alias.add",
          "namespace.create",
          "namespace.rules",
          "project.assign",
          "project.move",
        ]);
        expect(entries.every((e) => e.actor === "ops")).toBe(true);
        const hcdOnly = await s().listAudit(scope, {
          limit: 50,
          namespaces: new Set(["hcd"]),
        });
        expect(hcdOnly.map((e) => e.action).sort()).toEqual([
          "alias.add",
          "namespace.create",
          "namespace.rules",
          "project.move",
        ]);
        const other = await tenant();
        expect(
          await s().listAudit(other, { limit: 50, namespaces: "*" }),
        ).toEqual([]);
      });
    });
  });
}
