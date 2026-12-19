import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { MemoryStore } from "../../memory/store.js";
import { HANDLE_BASE } from "../../memory/migrations-v17.js";
import { HandleStore, isHandle } from "./handles.js";

let tmp = "";
const stores: MemoryStore[] = [];
afterEach(() => {
  for (const s of stores.splice(0)) s.close();
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

function open(path = ":memory:") {
  const s = new MemoryStore(path);
  stores.push(s);
  return s;
}

describe("HandleStore", () => {
  it("should allocate handles at or above 2^40 and below 2^53, never a local id", () => {
    const s = open();
    const h = new HandleStore(s.getRawDb());
    const a = h.forRemote("sc", "team", "pid", 1);
    const b = h.forRemote("sc", "team", "pid", 2);
    expect(a).toBe(HANDLE_BASE);
    expect(b).toBe(HANDLE_BASE + 1);
    expect(Number.isSafeInteger(b)).toBe(true);
    const local = s.insertObservation({
      sessionId: "s",
      projectPath: "/p",
      timestamp: 1,
      type: "decision",
      title: "t",
      content: "c",
      filePaths: [],
      tags: [],
      metadata: {},
    }).id;
    expect(isHandle(local)).toBe(false);
    expect(isHandle(a)).toBe(true);
  });

  it("should return the same handle for the same remote row and keep it across restarts", () => {
    tmp = realpathSync(makeTmpDir());
    const path = join(tmp, "m.db");
    const first = open(path);
    const h1 = new HandleStore(first.getRawDb()).forRemote(
      "sc",
      "team",
      "pid",
      7,
    );
    first.close();
    stores.splice(stores.indexOf(first), 1);
    const again = open(path);
    const hs = new HandleStore(again.getRawDb());
    expect(hs.forRemote("sc", "team", "pid", 7)).toBe(h1);
    expect(hs.get(h1)).toMatchObject({ remoteId: 7, route: "team" });
  });

  it("should give a pending write a handle that gains its remote id", () => {
    const s = open();
    const h = new HandleStore(s.getRawDb());
    const pending = h.forPending("sc", "team", "pid", "u1", 3);
    expect(h.get(pending)).toMatchObject({
      remoteId: null,
      uid: "u1",
      localId: 3,
    });
    h.attachRemote("team", "u1", 42, false);
    expect(h.get(pending)).toMatchObject({ remoteId: 42 });
    expect(h.remoteIdFor("team", "u1")).toBe(42);
    // A later search hit for the same row maps to the same handle.
    expect(h.forRemote("sc", "team", "pid", 42, "u1")).toBe(pending);
  });

  it("should keep scopes apart", () => {
    const s = open();
    const h = new HandleStore(s.getRawDb());
    expect(h.forRemote("a", "team", "pid", 7)).not.toBe(
      h.forRemote("b", "team", "pid", 7),
    );
  });

  it("should record a server-deduplicated row as shared", () => {
    const s = open();
    const h = new HandleStore(s.getRawDb());
    const x = h.forPending("sc", "team", "pid", "u1", 3);
    h.attachRemote("team", "u1", 9, true);
    expect(h.get(x)!.shared).toBe(true);
  });

  it("should return null for an unknown handle", () => {
    const s = open();
    expect(new HandleStore(s.getRawDb()).get(HANDLE_BASE + 99)).toBeNull();
  });
});
