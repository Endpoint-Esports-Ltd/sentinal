import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObservationQueue } from "../../sidecar/observation-queue.js";
import type { EngineHost, ToolFailure } from "./host.js";
import { SessionRegistry, createInstanceState } from "./state.js";
import {
  captureToolFailure,
  failureInputFrom,
  hostLog,
  shellFailureObservation,
  type ToolDeps,
  type ToolFailureSidecar,
} from "./tool-failure.js";

let tmp: string;
let observations: Array<Record<string, unknown>>;

function fakeSidecar(fail = false): ToolFailureSidecar {
  return {
    addObservation: async (o: Record<string, unknown>) => {
      if (fail) throw new Error("down");
      observations.push(o);
      return { id: observations.length };
    },
  } as unknown as ToolFailureSidecar;
}

const host: EngineHost = {
  log: () => {},
  sessionMessages: async () => null,
};

function deps(
  sidecar: ToolFailureSidecar | null,
): ToolDeps<ToolFailureSidecar> {
  return {
    sidecar,
    host,
    registry: new SessionRegistry(),
    instance: createInstanceState(),
    roots: { root: tmp, identity: tmp, workspace: tmp },
  };
}

function failure(over: Partial<ToolFailure> = {}): ToolFailure {
  return {
    tool: "edit",
    sessionID: "ses_1",
    partID: "prt_1",
    error: "oldString not found in content",
    input: { filePath: join(tmp, "src", "a.ts") },
    interrupted: false,
    ...over,
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sentinal-engine-failure-"));
  observations = [];
});

afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("failureInputFrom", () => {
  it("maps a thrown edit failure onto the classifier input", () => {
    const input = failureInputFrom(failure());
    expect(input).toEqual({
      toolName: "edit",
      command: undefined,
      filePath: join(tmp, "src", "a.ts"),
      error: "oldString not found in content",
    });
  });

  it("skips user permission decisions, interrupts, guard text and blanks", () => {
    expect(
      failureInputFrom(
        failure({
          error:
            "The user rejected permission to use this specific tool call with ...",
        }),
      ),
    ).toBeNull();
    expect(
      failureInputFrom(
        failure({
          error:
            "  The user has specified a rule which prevents you from using this specific tool call",
        }),
      ),
    ).toBeNull();
    expect(failureInputFrom(failure({ interrupted: true }))).toBeNull();
    expect(
      failureInputFrom(failure({ error: "[Sentinal TDD Guard] Cannot edit" })),
    ).toBeNull();
    expect(failureInputFrom(failure({ error: "   " }))).toBeNull();
    expect(failureInputFrom(failure({ tool: "" }))).toBeNull();
  });

  it("reads command and path aliases from the input", () => {
    const input = failureInputFrom(
      failure({ tool: "bash", input: { command: "ls x", path: "/p/q.ts" } }),
    );
    expect(input?.command).toBe("ls x");
    expect(input?.filePath).toBe("/p/q.ts");
  });
});

describe("shellFailureObservation", () => {
  const key = () => ({ projectPath: tmp, foreign: false });

  it("builds an auto-capture-failure payload for a non-zero exit", () => {
    const p = shellFailureObservation("ses_1", key(), {
      tool: "bash",
      command: "tsc -p .",
      output: "src/a.ts(1,1): error TS2304: Cannot find name 'x'.\n",
      exitCode: 2,
    });
    expect(p?.metadata.source).toBe("auto-capture-failure");
    expect(p?.metadata.exitCode).toBe(2);
  });

  it("returns null for exit 0 and for an aborted command", () => {
    expect(
      shellFailureObservation("ses_1", key(), {
        tool: "bash",
        output: "ok",
        exitCode: 0,
      }),
    ).toBeNull();
    expect(
      shellFailureObservation("ses_1", key(), {
        tool: "bash",
        command: "sleep 100",
        output:
          "x\n\n<shell_metadata>\nUser aborted the command\n</shell_metadata>",
        exitCode: 130,
      }),
    ).toBeNull();
  });
});

describe("hostLog", () => {
  it("swallows a throwing host log", async () => {
    const d = {
      host: {
        log: () => {
          throw new Error("x");
        },
        sessionMessages: async () => null,
      },
    };
    await expect(hostLog(d, "info", "m")).resolves.toBeUndefined();
  });
});

describe("captureToolFailure", () => {
  it("sends one auto-capture-failure observation per part id", async () => {
    const d = deps(fakeSidecar());
    expect(await captureToolFailure(d, failure())).toBe(true);
    expect(await captureToolFailure(d, failure())).toBe(false);
    expect(observations).toHaveLength(1);
    const obs = observations[0];
    expect(obs.type).toBe("error");
    expect(obs.sessionId).toBe("ses_1");
    expect(obs.projectPath).toBe(tmp);
    expect((obs.metadata as Record<string, unknown>).source).toBe(
      "auto-capture-failure",
    );
    expect(obs.filePaths).toEqual([join(tmp, "src", "a.ts")]);
  });

  it("records nothing for a user permission rejection", async () => {
    const d = deps(fakeSidecar());
    const captured = await captureToolFailure(
      d,
      failure({
        error: "The user rejected permission to use this specific tool call",
      }),
    );
    expect(captured).toBe(false);
    expect(observations).toHaveLength(0);
  });

  it("ignores a failure without a part id", async () => {
    const d = deps(fakeSidecar());
    expect(await captureToolFailure(d, failure({ partID: "" }))).toBe(false);
    expect(observations).toHaveLength(0);
  });

  it("queues offline when the sidecar is unavailable or fails", async () => {
    const enqueued: unknown[] = [];
    const spy = spyOn(ObservationQueue, "enqueue").mockImplementation(((
      o: unknown,
    ) => {
      enqueued.push(o);
    }) as typeof ObservationQueue.enqueue);
    try {
      expect(await captureToolFailure(deps(null), failure())).toBe(true);
      expect(
        await captureToolFailure(
          deps(fakeSidecar(true)),
          failure({ partID: "prt_2" }),
        ),
      ).toBe(true);
      expect(enqueued).toHaveLength(2);
    } finally {
      spy.mockRestore();
    }
  });

  it("never throws", async () => {
    const d = deps(fakeSidecar());
    const bad = { ...failure(), input: null } as unknown as ToolFailure;
    await expect(captureToolFailure(d, bad)).resolves.toBeDefined();
  });
});
