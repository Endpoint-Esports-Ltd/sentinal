import { describe, it, expect } from "bun:test";
import { realpathSync, rmSync } from "node:fs";
import { captureTools, makeTmpDir } from "../test-helpers.js";
import { registerSharedTools } from "./share-mcp-tools.js";
import { readSharedMemory } from "./shared.js";

const obs = (id: number, type = "decision") => ({
  id,
  type,
  title: `t${id}`,
  content: "c",
  tags: [],
  filePaths: [],
  timestamp: Date.UTC(2026, 0, 2),
  metadata: {},
});

function tools(client: unknown) {
  return captureTools(
    (server, deps) => registerSharedTools(server, deps as never),
    { client: client as never },
  );
}

describe("memory_share", () => {
  it("should share handles on the server and still write the file channel", async () => {
    const dir = realpathSync(makeTmpDir());
    try {
      const shares: any[] = [];
      const client = {
        memoryGet: async () => [obs(5_000_000_001), obs(3)],
        memoryShare: async (id: number, shared: boolean) => {
          shares.push({ id, shared });
          return id === 3 ? { status: "local" } : { status: "promoted+shared" };
        },
      };
      const r = await tools(client).get("memory_share")!({
        ids: [5_000_000_001, 3],
        project: dir,
      });
      const text = r.content[0].text;
      expect(text).toContain("Promoted 2 observation(s)");
      expect(text).toContain("#5000000001 server: promoted+shared");
      expect(text).not.toContain("#3 server");
      expect(shares).toEqual([
        { id: 5_000_000_001, shared: true },
        { id: 3, shared: true },
      ]);
      expect(readSharedMemory(dir).map((o) => o.title)).toEqual([
        "t5000000001",
        "t3",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should keep today's text exactly for local ids and old sidecars", async () => {
    const dir = realpathSync(makeTmpDir());
    try {
      const client = {
        memoryGet: async () => [obs(3), obs(4, "error")],
        memoryShare: async () => {
          throw new Error("404");
        },
      };
      const r = await tools(client).get("memory_share")!({
        ids: [3, 4],
        project: dir,
      });
      expect(r.content[0].text).toBe(
        "Promoted 1 observation(s) to shared project memory. Rejected 1 (only decision/discovery/pattern types allowed).",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("should report a server refusal with its message", async () => {
    const dir = realpathSync(makeTmpDir());
    try {
      const client = {
        memoryGet: async () => [obs(5_000_000_002)],
        memoryShare: async () => ({
          status: "refused",
          message: "only the author can promote a private observation",
        }),
      };
      const r = await tools(client).get("memory_share")!({
        ids: [5_000_000_002],
        project: dir,
      });
      expect(r.content[0].text).toContain(
        "#5000000002 server: refused (only the author can promote a private observation)",
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
