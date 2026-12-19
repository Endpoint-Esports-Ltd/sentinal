import { describe, it, expect } from "bun:test";
import { emitSpecSynced } from "../../spec/sync-hooks.js";
import { createSyncLoop } from "./client-sync.js";

function setup() {
  const passes: Array<string | undefined> = [];
  const ticks: string[] = [];
  const inflight: Promise<unknown>[] = [];
  const loop = createSyncLoop({
    specPass: async (key) => {
      passes.push(key);
      return { synced: 0, pending: 0 };
    },
    ticks: [
      async () => {
        ticks.push("notify");
      },
    ],
    track: (p) => inflight.push(p),
    debounceMs: 5,
  });
  const settle = async () => {
    await new Promise((r) => setTimeout(r, 20));
    await Promise.allSettled(inflight);
  };
  return { loop, passes, ticks, settle };
}

describe("createSyncLoop", () => {
  it("should debounce spec emits per project into one pass", async () => {
    const { loop, passes, settle } = setup();
    loop.start();
    emitSpecSynced({ projectPath: "/a", slug: "x", key: "/a::x" });
    emitSpecSynced({ projectPath: "/a", slug: "y", key: "/a::y" });
    emitSpecSynced({ projectPath: "/b", slug: "x", key: "/b::x" });
    await settle();
    expect(passes.sort()).toEqual(["/a", "/b"]);
    loop.stop();
  });

  it("should ignore emits after stop", async () => {
    const { loop, passes, settle } = setup();
    loop.start();
    loop.stop();
    emitSpecSynced({ projectPath: "/a", slug: "x", key: "/a::x" });
    await settle();
    expect(passes).toEqual([]);
  });

  it("should run a full spec pass and every extra tick on tick()", async () => {
    const { loop, passes, ticks, settle } = setup();
    await loop.tick();
    await settle();
    expect(passes).toEqual([undefined]);
    expect(ticks).toEqual(["notify"]);
  });
});
