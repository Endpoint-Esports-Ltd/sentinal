import { describe, expect, it } from "bun:test";
import { runAdminContract } from "./contract-admin.js";
import { runSpecsContract } from "./contract-specs.js";
import { runTeamContract } from "./contract-team.js";
import { runStorageContract } from "./contract.js";
import { createMemoryStorage } from "./memory.js";

runStorageContract("memory", async () => ({
  storage: createMemoryStorage(),
  dispose: async () => {},
}));

runAdminContract("memory", async () => ({
  storage: createMemoryStorage(),
  dispose: async () => {},
}));

runTeamContract("memory", async () => ({
  storage: createMemoryStorage(),
  dispose: async () => {},
}));

runSpecsContract("memory", async () => ({
  storage: createMemoryStorage(),
  dispose: async () => {},
}));

describe("memory storage scope guard", () => {
  it("should throw when a data method is called without a scope", async () => {
    const s = createMemoryStorage();
    const calls: [string, unknown[]][] = [
      ["ensureTenant", []],
      ["listNamespaces", []],
      ["createObservation", []],
      ["getObservations", []],
      ["timeline", []],
      ["stats", []],
      ["searchCandidates", []],
      ["claimEmbedJobs", []],
      ["storeVectors", []],
    ];
    for (const [name, args] of calls) {
      const fn = (s as unknown as Record<string, (...a: unknown[]) => unknown>)[
        name
      ]!;
      await expect(
        (async () => fn.apply(s, [undefined, ...args]))(),
      ).rejects.toThrow(/scope/);
    }
  });

  it("should reject a queue call with a non-queue scope", async () => {
    const s = createMemoryStorage();
    await expect(
      s.claimEmbedJobs({ tenantId: "t", subject: "x" } as never, 1),
    ).rejects.toThrow(/scope/);
  });
});

describe("memory storage test hooks", () => {
  it("should add namespaces for tests", async () => {
    const s = createMemoryStorage();
    const scope = { tenantId: "t", subject: "a" };
    await s.ensureTenant(scope);
    s.addNamespace("t", "team-a");
    expect(await s.listNamespaces(scope)).toEqual(["default", "team-a"]);
  });
});
