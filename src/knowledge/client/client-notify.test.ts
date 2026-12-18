import { describe, it, expect } from "bun:test";
import { createNotifier } from "./client-notify.js";

function setup() {
  let clock = 1_000_000;
  const synced: string[] = [];
  const n = createNotifier({
    route: async (key) =>
      key === "/none" ? null : ({ projectKey: key } as never),
    sync: async (r) => {
      synced.push((r as { projectKey: string }).projectKey);
    },
    keys: () => ["/a", "/b"],
    now: () => clock,
  });
  return { n, synced, advance: (ms: number) => (clock += ms) };
}

describe("createNotifier", () => {
  it("should sync a project at most once per minute", async () => {
    const { n, synced, advance } = setup();
    await n.sync("/a");
    await n.sync("/a");
    expect(synced).toEqual(["/a"]);
    advance(61_000);
    await n.sync("/a");
    expect(synced).toEqual(["/a", "/a"]);
  });

  it("should skip an unrouted project", async () => {
    const { n, synced } = setup();
    await n.sync("/none");
    expect(synced).toEqual([]);
  });

  it("should sync every routed key on a tick every five minutes", async () => {
    const { n, synced, advance } = setup();
    await n.tick();
    expect(synced).toEqual(["/a", "/b"]);
    advance(120_000);
    await n.tick();
    expect(synced).toHaveLength(2);
    advance(200_000);
    await n.tick();
    expect(synced).toHaveLength(4);
  });
});
