import { describe, it, expect, afterEach } from "bun:test";
import { realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { makeTmpDir } from "../../test-helpers.js";
import { AssociationCache } from "./associations.js";

let tmp = "";
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true });
  tmp = "";
});

function cache(now: () => number, ttlMs = 1000) {
  tmp = tmp || realpathSync(makeTmpDir());
  return new AssociationCache({
    path: join(tmp, "knowledge-associations.json"),
    ttlMs,
    now,
  });
}

describe("AssociationCache", () => {
  it("should persist an association with mode 0600 and read it back", () => {
    let now = 100;
    const c = cache(() => now);
    c.set("pid1_a", { server: "team", namespace: "hcd" });
    const again = cache(() => now);
    expect(again.get("pid1_a")).toEqual({
      server: "team",
      namespace: "hcd",
      at: 100,
    });
    expect(
      statSync(join(tmp, "knowledge-associations.json")).mode & 0o777,
    ).toBe(0o600);
    now = 2000;
    expect(again.get("pid1_a")).toBeNull();
  });

  it("should survive a corrupt file", () => {
    tmp = realpathSync(makeTmpDir());
    writeFileSync(join(tmp, "knowledge-associations.json"), "{nope");
    const c = cache(() => 1);
    expect(c.get("pid1_a")).toBeNull();
    c.set("pid1_a", { server: "s", namespace: null });
    expect(c.get("pid1_a")?.server).toBe("s");
  });

  it("should forget an association", () => {
    const c = cache(() => 1);
    c.set("pid1_a", { server: "s", namespace: null });
    c.delete("pid1_a");
    expect(c.get("pid1_a")).toBeNull();
  });
});
