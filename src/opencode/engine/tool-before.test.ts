import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { EngineHost, LogLevel, ToolCall } from "./host.js";
import { SessionRegistry, createInstanceState } from "./state.js";
import {
  beforeTool,
  tddGuardMessage,
  type ToolBeforeDeps,
  type ToolBeforeSidecar,
} from "./tool-before.js";

let tmp: string;
let logs: Array<[LogLevel, string]>;

interface FakeOpts {
  state?: string;
  hasActiveSpec?: boolean;
  throwTdd?: boolean;
  memory?: Array<Record<string, unknown>>;
}

function fakeSidecar(o: FakeOpts = {}): {
  sidecar: ToolBeforeSidecar;
  lookups: string[];
} {
  const lookups: string[] = [];
  const sidecar = {
    getTddState: async (filePath: string) => {
      lookups.push(filePath);
      if (o.throwTdd) throw new Error("sidecar down");
      return {
        state: o.state ?? "IDLE",
        hasActiveSpec: o.hasActiveSpec ?? true,
      };
    },
    memorySearch: async () => o.memory ?? [],
  };
  return { sidecar: sidecar as unknown as ToolBeforeSidecar, lookups };
}

function host(): EngineHost {
  return {
    log: (level, message) => {
      logs.push([level, message]);
    },
    sessionMessages: async () => null,
  };
}

function deps(sidecar: ToolBeforeSidecar | null): ToolBeforeDeps {
  return {
    sidecar,
    host: host(),
    registry: new SessionRegistry(),
    instance: createInstanceState(),
    roots: { root: tmp, identity: tmp, workspace: tmp },
  };
}

function call(tool: string, args: Record<string, unknown>): ToolCall {
  return { tool, sessionID: "ses_1", callID: "c1", args };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sentinal-engine-before-"));
  mkdirSync(join(tmp, "src"), { recursive: true });
  logs = [];
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("tddGuardMessage", () => {
  it("describes each state", () => {
    expect(tddGuardMessage("IDLE")).toContain("no test has been written yet");
    expect(tddGuardMessage("TEST_WRITTEN")).toContain("not confirmed to fail");
    expect(tddGuardMessage("WHAT")).toContain("TDD state is unknown");
    expect(tddGuardMessage("IDLE")).toStartWith("[Sentinal TDD Guard]");
  });
});

describe("beforeTool — TDD guard", () => {
  const impl = () => join(tmp, "src", "service.ts");

  it("blocks a guarded impl file in IDLE with an active spec", async () => {
    const { sidecar } = fakeSidecar({ state: "IDLE" });
    const r = await beforeTool(
      deps(sidecar),
      call("edit", { filePath: impl() }),
    );
    expect(r.block).toContain("[Sentinal TDD Guard]");
    expect(r.block).toContain("no test has been written yet");
  });

  it("allows when RED_CONFIRMED", async () => {
    const { sidecar } = fakeSidecar({ state: "RED_CONFIRMED" });
    const r = await beforeTool(
      deps(sidecar),
      call("write", { filePath: impl() }),
    );
    expect(r.block).toBeUndefined();
  });

  it("allows without an active spec", async () => {
    const { sidecar } = fakeSidecar({ hasActiveSpec: false });
    const r = await beforeTool(
      deps(sidecar),
      call("edit", { filePath: impl() }),
    );
    expect(r.block).toBeUndefined();
  });

  it("does not guard test files, non-edit tools or a missing sidecar", async () => {
    const { sidecar, lookups } = fakeSidecar();
    const d = deps(sidecar);
    expect(
      (
        await beforeTool(
          d,
          call("edit", { filePath: join(tmp, "src", "a.test.ts") }),
        )
      ).block,
    ).toBeUndefined();
    expect(
      (await beforeTool(d, call("read", { filePath: impl() }))).block,
    ).toBeUndefined();
    expect(lookups).toHaveLength(0);
    expect(
      (await beforeTool(deps(null), call("edit", { filePath: impl() }))).block,
    ).toBeUndefined();
  });

  it("fails open when the sidecar throws", async () => {
    const { sidecar } = fakeSidecar({ throwTdd: true });
    const r = await beforeTool(
      deps(sidecar),
      call("edit", { filePath: impl() }),
    );
    expect(r.block).toBeUndefined();
  });

  it("resolves a relative path against the workspace, not process.cwd()", async () => {
    const { sidecar, lookups } = fakeSidecar({ state: "IDLE" });
    const r = await beforeTool(
      deps(sidecar),
      call("write", { filePath: "src/service.ts" }),
    );
    expect(r.block).toContain("[Sentinal TDD Guard]");
    expect(lookups).toEqual([impl()]);
  });

  it("guards every target of an apply_patch", async () => {
    const { sidecar, lookups } = fakeSidecar({ state: "IDLE" });
    const patchText = [
      "*** Begin Patch",
      "*** Add File: src/x.md",
      "+hi",
      "*** Update File: src/y.ts",
      "@@",
      "-a",
      "+b",
      "*** End Patch",
    ].join("\n");
    const r = await beforeTool(
      deps(sidecar),
      call("apply_patch", { patchText }),
    );
    expect(r.block).toContain("[Sentinal TDD Guard]");
    expect(lookups.some((p) => p.endsWith("y.ts"))).toBe(true);
  });
});

describe("beforeTool — hints", () => {
  it("logs a grep hint for a semantic-looking pattern", async () => {
    const d = deps(null);
    const r = await beforeTool(
      d,
      call("grep", { pattern: "how does auth work" }),
    );
    expect(r.block).toBeUndefined();
    expect(r.hints.length).toBe(1);
    expect(logs.some(([, m]) => m.includes("semantic query"))).toBe(true);
  });

  it("logs a webfetch hint", async () => {
    const r = await beforeTool(deps(null), call("webfetch", { url: "x" }));
    expect(r.hints[0]).toContain("web-fetch");
    expect(logs).toHaveLength(1);
  });

  it("queues a pre-edit guide for the model and logs it", async () => {
    const file = join(tmp, "src", "notes.md");
    const { sidecar } = fakeSidecar({
      memory: [
        {
          id: 1,
          title: "Watch out",
          type: "discovery",
          timestamp: Date.now(),
          filePaths: [file],
        },
      ],
    });
    const d = deps(sidecar);
    const r = await beforeTool(d, call("edit", { filePath: file }));
    expect(r.block).toBeUndefined();
    expect(r.hints.some((h) => h.includes("Watch out"))).toBe(true);
    expect(logs.some(([, m]) => m.includes("Watch out"))).toBe(true);
    const blocks = d.registry.get("ses_1").foreignContext.systemBlocks();
    expect(blocks.join("\n")).toContain("Watch out");
  });

  it("never throws on a hostile host log", async () => {
    const d = deps(null);
    d.host = {
      log: () => {
        throw new Error("boom");
      },
      sessionMessages: async () => null,
    };
    const r = await beforeTool(d, call("webfetch", {}));
    expect(r.hints).toHaveLength(1);
  });
});
