import { describe, it, expect } from "bun:test";
import { emitSpecSynced, onSpecSynced } from "./sync-hooks.js";

describe("spec sync hooks", () => {
  it("should call listeners until they unsubscribe", () => {
    const seen: string[] = [];
    const off = onSpecSynced((e) => seen.push(`${e.projectPath}:${e.slug}`));
    emitSpecSynced({ projectPath: "/p", slug: "a", key: "/p::a" });
    off();
    emitSpecSynced({ projectPath: "/p", slug: "b", key: "/p::b" });
    expect(seen).toEqual(["/p:a"]);
  });

  it("should never throw when a listener throws", () => {
    const off = onSpecSynced(() => {
      throw new Error("boom");
    });
    const seen: string[] = [];
    const off2 = onSpecSynced((e) => seen.push(e.slug));
    expect(() =>
      emitSpecSynced({ projectPath: "/p", slug: "c", key: "/p::c" }),
    ).not.toThrow();
    expect(seen).toEqual(["c"]);
    off();
    off2();
  });
});

describe("SpecStore.syncFromPlanFile announces the sync", () => {
  it("should emit the canonical project, slug and key once per sync", async () => {
    const { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } =
      await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const { MemoryStore } = await import("../memory/store.js");
    const { SpecStore } = await import("./store.js");
    const tmp = realpathSync(mkdtempSync(join(tmpdir(), "spec-hooks-")));
    const plans = join(tmp, "docs", "plans");
    mkdirSync(plans, { recursive: true });
    const plan = join(plans, "2026-01-01-x.md");
    writeFileSync(plan, "# X\n\nStatus: PENDING\nType: Feature\n");
    const mem = new MemoryStore(":memory:");
    const seen: Array<{ projectPath: string; slug: string; key: string }> = [];
    const off = onSpecSynced((e) => seen.push(e));
    try {
      new SpecStore(mem).syncFromPlanFile(plan, tmp);
      expect(seen).toHaveLength(1);
      expect(seen[0]!.slug).toBe("2026-01-01-x");
      expect(seen[0]!.key).toBe(`${seen[0]!.projectPath}::2026-01-01-x`);
    } finally {
      off();
      mem.close();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
