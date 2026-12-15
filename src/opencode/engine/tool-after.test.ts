import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as nest from "../../checkers/nestjs.js";
import { ObservationQueue } from "../../sidecar/observation-queue.js";
import { CONTEXT_CHECK_INTERVAL } from "../../sessions/token-usage.js";
import type {
  EngineHost,
  LogLevel,
  SessionMessage,
  ToolResult,
} from "./host.js";
import { SessionRegistry, createInstanceState } from "./state.js";
import {
  afterTool,
  type ToolAfterDeps,
  type ToolAfterSidecar,
} from "./tool-after.js";

let tmp: string;
let logs: Array<[LogLevel, string]>;
let spies: Array<{ mockRestore(): void }>;

interface Recorded {
  observations: Array<Record<string, unknown>>;
  setStates: Array<Record<string, unknown>>;
  transitions: Array<{ action: string; projectPath: string }>;
}

function fakeSidecar(currentState = "IDLE"): {
  sidecar: ToolAfterSidecar;
  rec: Recorded;
} {
  const rec: Recorded = { observations: [], setStates: [], transitions: [] };
  const sidecar = {
    getTddState: async () => ({ state: currentState, hasActiveSpec: true }),
    setTddState: async (o: Record<string, unknown>) => {
      rec.setStates.push(o);
      return { ok: true };
    },
    tddTransition: async (
      action: string,
      _spec: string | undefined,
      projectPath: string,
    ) => {
      rec.transitions.push({ action, projectPath });
      return { count: 1 };
    },
    addObservation: async (o: Record<string, unknown>) => {
      rec.observations.push(o);
      return { id: rec.observations.length };
    },
  };
  return { sidecar: sidecar as unknown as ToolAfterSidecar, rec };
}

function makeHost(messages: SessionMessage[] | null = null): {
  host: EngineHost;
  asked: string[];
} {
  const asked: string[] = [];
  return {
    asked,
    host: {
      log: (level, message) => {
        logs.push([level, message]);
      },
      sessionMessages: async (id) => {
        asked.push(id);
        return messages;
      },
    },
  };
}

function deps(
  sidecar: ToolAfterSidecar | null,
  host: EngineHost = makeHost().host,
): ToolAfterDeps {
  return {
    sidecar,
    host,
    registry: new SessionRegistry(),
    instance: createInstanceState(),
    roots: { root: tmp, identity: tmp, workspace: tmp },
  };
}

function result(over: Partial<ToolResult>): ToolResult {
  return {
    tool: "bash",
    sessionID: "ses_1",
    args: {},
    output: "",
    metadata: {},
    ...over,
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sentinal-engine-after-"));
  mkdirSync(join(tmp, "src"), { recursive: true });
  logs = [];
  spies = [
    spyOn(ObservationQueue, "enqueue").mockImplementation(
      (() => {}) as typeof ObservationQueue.enqueue,
    ),
  ];
});

afterEach(() => {
  for (const s of spies) s.mockRestore();
  delete process.env.SENTINAL_CONTEXT_WINDOW;
  rmSync(tmp, { recursive: true, force: true });
});

describe("afterTool — quality phase", () => {
  it("blocks a 600+ line TS file", async () => {
    const file = join(tmp, "src", "big.ts");
    writeFileSync(file, "export const x = 1;\n".repeat(650));
    const { sidecar, rec } = fakeSidecar();
    const r = await afterTool(
      deps(sidecar),
      result({ tool: "write", args: { filePath: file } }),
    );
    expect(r.block).toContain("[Sentinal] Blocking due to critical issues");
    expect(r.block).toContain("651 lines");
    expect(logs.some(([lvl]) => lvl === "error")).toBe(true);
    await r.pending;
    // A blocked call skips the async phase, as before.
    expect(rec.observations).toHaveLength(0);
  });

  it("blocks on a NestJS error", async () => {
    spies.push(
      spyOn(nest, "checkNestPatterns").mockImplementation(() => [
        { severity: "error", message: "bad controller" },
      ]),
    );
    const file = join(tmp, "src", "a.controller.ts");
    writeFileSync(file, "export class A {}\n");
    writeFileSync(join(tmp, "src", "a.controller.test.ts"), "\n");
    const r = await afterTool(
      deps(null),
      result({ tool: "edit", args: { filePath: file } }),
    );
    expect(r.block).toContain("[NestJS] bad controller");
  });

  it("warns (no block) for a missing companion test", async () => {
    const file = join(tmp, "src", "small.ts");
    writeFileSync(file, "export const y = 2;\n");
    const r = await afterTool(
      deps(null),
      result({ tool: "edit", args: { filePath: file } }),
    );
    expect(r.block).toBeUndefined();
    expect(
      logs.some(
        ([lvl, m]) => lvl === "warn" && m.includes("No companion test"),
      ),
    ).toBe(true);
    await r.pending;
  });

  it("does nothing for a non-memory tool", async () => {
    const { sidecar, rec } = fakeSidecar();
    const r = await afterTool(
      deps(sidecar),
      result({ tool: "read", args: {} }),
    );
    await r.pending;
    expect(r.block).toBeUndefined();
    expect(rec.observations).toHaveLength(0);
    expect(rec.transitions).toHaveLength(0);
  });
});

describe("afterTool — TDD tracker", () => {
  it("marks the impl TEST_WRITTEN when a test file is written", async () => {
    const file = join(tmp, "src", "svc.test.ts");
    writeFileSync(file, "\n");
    const { sidecar, rec } = fakeSidecar("IDLE");
    const r = await afterTool(
      deps(sidecar),
      result({ tool: "write", args: { filePath: file } }),
    );
    await r.pending;
    expect(rec.setStates).toHaveLength(1);
    expect(rec.setStates[0].state).toBe("TEST_WRITTEN");
    expect(rec.setStates[0].filePath).toBe(join(tmp, "src", "svc.ts"));
  });

  it("never downgrades RED_CONFIRMED", async () => {
    const file = join(tmp, "src", "svc.test.ts");
    writeFileSync(file, "\n");
    const { sidecar, rec } = fakeSidecar("RED_CONFIRMED");
    const r = await afterTool(
      deps(sidecar),
      result({ tool: "edit", args: { filePath: file } }),
    );
    await r.pending;
    expect(rec.setStates).toHaveLength(0);
  });

  it("confirms RED on a failing test run and GREEN on a passing one", async () => {
    const { sidecar, rec } = fakeSidecar();
    const d = deps(sidecar);
    let r = await afterTool(
      d,
      result({
        args: { command: "bun test" },
        output: " 0 pass\n 2 fail\n",
        exitCode: 1,
      }),
    );
    await r.pending;
    r = await afterTool(
      d,
      result({
        args: { command: "bun test" },
        output: " 3 pass\n 0 fail\n",
        exitCode: 0,
      }),
    );
    await r.pending;
    expect(rec.transitions.map((t) => t.action)).toEqual([
      "confirm_red",
      "confirm_green",
    ]);
    expect(rec.transitions[0].projectPath).toBe(tmp);
  });
});

describe("afterTool — memory capture", () => {
  it("bash exit 1 produces one auto-capture-failure observation", async () => {
    const { sidecar, rec } = fakeSidecar();
    const r = await afterTool(
      deps(sidecar),
      result({
        args: { command: "tsc -p ." },
        output: "src/a.ts(1,1): error TS2304: Cannot find name 'x'.\n",
        metadata: { exit: 99 },
        exitCode: 1,
      }),
    );
    await r.pending;
    const failures = rec.observations.filter(
      (o) =>
        (o.metadata as Record<string, unknown>).source ===
        "auto-capture-failure",
    );
    expect(failures).toHaveLength(1);
    expect((failures[0].metadata as Record<string, unknown>).exitCode).toBe(1);
    expect(failures[0].sessionId).toBe("ses_1");
  });

  it("exit 0, or an exit only in metadata, produces no failure observation", async () => {
    const { sidecar, rec } = fakeSidecar();
    const d = deps(sidecar);
    let r = await afterTool(
      d,
      result({ args: { command: "ls" }, output: "a\n", exitCode: 0 }),
    );
    await r.pending;
    r = await afterTool(
      d,
      result({
        args: { command: "tsc" },
        output: "error TS1: x\n",
        metadata: { exit: 2 },
      }),
    );
    await r.pending;
    expect(
      rec.observations.filter(
        (o) =>
          (o.metadata as Record<string, unknown>).source ===
          "auto-capture-failure",
      ),
    ).toHaveLength(0);
  });

  it("records the event in the session buffer before sending the failure", async () => {
    const order: string[] = [];
    const { sidecar } = fakeSidecar();
    const d = deps(sidecar);
    const state = d.registry.get("ses_1");
    const origPush = state.eventBuffer.push.bind(state.eventBuffer);
    state.eventBuffer.push = (e) => {
      order.push("push");
      return origPush(e);
    };
    (sidecar as unknown as { addObservation: unknown }).addObservation =
      async () => {
        order.push("send");
        return { id: 1 };
      };
    const r = await afterTool(
      d,
      result({
        args: { command: "tsc" },
        output: "error TS2304: nope\n",
        exitCode: 2,
      }),
    );
    await r.pending;
    expect(order[0]).toBe("push");
    expect(order).toContain("send");
  });
});

describe("afterTool — context monitoring", () => {
  const high: SessionMessage[] = [
    {
      info: {
        role: "assistant",
        tokens: {
          input: 96_000,
          output: 1,
          reasoning: 0,
          cache: { read: 0, write: 0 },
        },
      },
    },
  ];

  it("checks every CONTEXT_CHECK_INTERVAL calls and logs a warning", async () => {
    process.env.SENTINAL_CONTEXT_WINDOW = "100000";
    const { host, asked } = makeHost(high);
    const d = deps(null, host);
    for (let i = 0; i < CONTEXT_CHECK_INTERVAL; i++) {
      const r = await afterTool(
        d,
        result({ args: { command: "ls" }, exitCode: 0 }),
      );
      await r.pending;
    }
    expect(asked).toEqual(["ses_1"]);
    expect(
      logs.some(([lvl, m]) => lvl === "error" && m.startsWith("[Sentinal]")),
    ).toBe(true);
  });

  it("skips eager opencode- placeholder ids and a null host answer", async () => {
    const { host, asked } = makeHost(null);
    const d = deps(null, host);
    for (let i = 0; i < CONTEXT_CHECK_INTERVAL; i++) {
      const r = await afterTool(
        d,
        result({
          sessionID: "opencode-123",
          args: { command: "ls" },
          exitCode: 0,
        }),
      );
      await r.pending;
    }
    expect(asked).toHaveLength(0);
    for (let i = 0; i < CONTEXT_CHECK_INTERVAL; i++) {
      const r = await afterTool(
        d,
        result({ args: { command: "ls" }, exitCode: 0 }),
      );
      await r.pending;
    }
    expect(asked).toEqual(["ses_1"]);
    expect(logs).toHaveLength(0);
  });
});
