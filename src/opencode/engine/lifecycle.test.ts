import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ObservationQueue } from "../../sidecar/observation-queue.js";
import * as disposeModule from "../plugin-dispose.js";
import * as instructionsModule from "../../hooks/instructions-loaded.js";
import * as taskCreatedModule from "../../hooks/task-created.js";
import * as fileLog from "../../utils/file-log.js";
import type { EngineHost, LogLevel } from "./host.js";
import { SessionRegistry, createInstanceState } from "./state.js";
import {
  onSessionAdopted,
  onSessionCreated,
  onSessionDeleted,
  type LifecycleDeps,
  type LifecycleSidecar,
} from "./lifecycle.js";

interface Calls {
  created: string[];
  ended: Array<{ id: string; notification?: boolean }>;
  order: string[];
  observations: unknown[];
}

function fakeSidecar(
  opts: {
    active?: Array<{ id: string; projectPath: string; assistant: string }>;
    memory?: string | null;
    failEnd?: boolean;
  } = {},
): { sidecar: LifecycleSidecar; calls: Calls } {
  const calls: Calls = { created: [], ended: [], order: [], observations: [] };
  const sidecar = {
    createSession: async (o: { id: string }) => {
      calls.created.push(o.id);
      calls.order.push(`create:${o.id}`);
      return { id: o.id };
    },
    endSession: async (id: string, o: { notification?: boolean } = {}) => {
      calls.order.push(`end:${id}`);
      if (opts.failEnd) throw new Error("end failed");
      calls.ended.push({ id, notification: o.notification });
    },
    getActiveSessions: async () => opts.active ?? [],
    restoreContext: async () => ({
      hasMemory: !!opts.memory,
      markdown: opts.memory ?? null,
    }),
    addObservation: async (o: unknown) => {
      calls.observations.push(o);
      return { id: 1 };
    },
  };
  return { sidecar: sidecar as unknown as LifecycleSidecar, calls };
}

function fakeHost(): { host: EngineHost; logs: Array<[LogLevel, string]> } {
  const logs: Array<[LogLevel, string]> = [];
  return {
    logs,
    host: {
      log: (level, message) => {
        logs.push([level, message]);
      },
      sessionMessages: async () => null,
    },
  };
}

let tmp: string;
let spies: Array<ReturnType<typeof spyOn>>;
let stopped: string[];

function deps(
  sidecar: LifecycleSidecar | null,
  host: EngineHost,
  registry = new SessionRegistry(),
  root: string | null = tmp,
): LifecycleDeps {
  return {
    sidecar,
    host,
    registry,
    instance: createInstanceState(),
    roots: {
      root,
      reason: root ? undefined : "no root",
      identity: tmp,
      workspace: tmp,
    } as LifecycleDeps["roots"],
    processes: {
      stopDashboard: () => stopped.push("dashboard"),
      stopSidecar: () => stopped.push("sidecar"),
    },
  };
}

beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), "sentinal-engine-lifecycle-"));
  stopped = [];
  spies = [
    spyOn(ObservationQueue, "pending").mockReturnValue(0),
    spyOn(ObservationQueue, "enqueue").mockImplementation(() => {}),
    spyOn(fileLog, "logToFile").mockImplementation(() => {}),
    spyOn(instructionsModule, "processInstructionsLoaded").mockResolvedValue(
      undefined as never,
    ),
    spyOn(taskCreatedModule, "processTaskCreated").mockResolvedValue(
      undefined as never,
    ),
  ];
});

afterEach(() => {
  for (const s of spies) s.mockRestore();
  rmSync(tmp, { recursive: true, force: true });
});

describe("onSessionCreated", () => {
  it("creates the sidecar session under the canonical identity and registers state", async () => {
    const { sidecar, calls } = fakeSidecar();
    const { host } = fakeHost();
    const d = deps(sidecar, host);
    const state = await onSessionCreated(d, { sessionID: "ses_1" });
    expect(calls.created).toEqual(["ses_1"]);
    expect(state.sessionID).toBe("ses_1");
    expect(state.isSubagent).toBe(false);
    expect(d.registry.peek("ses_1")).toBe(state);
  });

  it("marks a session with a parent as a subagent and reports TaskCreated", async () => {
    const { sidecar } = fakeSidecar();
    const { host } = fakeHost();
    const state = await onSessionCreated(deps(sidecar, host), {
      sessionID: "ses_child",
      parentID: "ses_parent",
      title: "Explore",
    });
    expect(state.isSubagent).toBe(true);
    const spy = spies[4];
    expect(spy).toHaveBeenCalledTimes(1);
    const arg = spy.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.task_id).toBe("ses_child");
    expect(arg.task_subject).toBe("Explore");
  });

  it("ends the previous (eager) session before creating, and moves its state", async () => {
    const { sidecar, calls } = fakeSidecar();
    const { host } = fakeHost();
    const d = deps(sidecar, host);
    d.registry.get("opencode-1").toolCallCount = 4;
    const state = await onSessionCreated(
      d,
      { sessionID: "ses_real" },
      { previousID: "opencode-1" },
    );
    expect(calls.order).toEqual(["end:opencode-1", "create:ses_real"]);
    expect(calls.ended).toEqual([{ id: "opencode-1", notification: false }]);
    expect(state.toolCallCount).toBe(4);
    expect(d.registry.has("opencode-1")).toBe(false);
  });

  it("restores memory to the host log and writes compact-state.json to the root", async () => {
    const { sidecar } = fakeSidecar({ memory: "## Memory\nstuff" });
    const { host, logs } = fakeHost();
    await onSessionCreated(deps(sidecar, host), { sessionID: "s" });
    expect(logs).toContainEqual(["info", "## Memory\nstuff"]);
    const file = join(tmp, ".sentinal", "compact-state.json");
    const st = JSON.parse(readFileSync(file, "utf-8"));
    expect(st.memoryContext).toBe("## Memory\nstuff");
    expect(st.activePlan).toBeNull();
    expect(st.cwd).toBe(tmp);
  });

  it("skips compact-state.json when there is no writable root", async () => {
    const { sidecar } = fakeSidecar({ memory: "m" });
    const { host } = fakeHost();
    await onSessionCreated(deps(sidecar, host, new SessionRegistry(), null), {
      sessionID: "s",
    });
    expect(existsSync(join(tmp, ".sentinal", "compact-state.json"))).toBe(
      false,
    );
  });

  it("warns about other active sessions on the same project", async () => {
    // The conflict filter compares against the canonical identity (tmp).
    const { sidecar } = fakeSidecar({
      active: [
        { id: "s", projectPath: tmp, assistant: "opencode" },
        { id: "other", projectPath: tmp, assistant: "claude" },
        { id: "elsewhere", projectPath: "/x", assistant: "claude" },
      ],
    });
    const { host, logs } = fakeHost();
    await onSessionCreated(deps(sidecar, host), { sessionID: "s" });
    const warn = logs.find(([l]) => l === "warn");
    expect(warn?.[1]).toContain("other (claude)");
  });

  it("announces a restored active plan from compact-state.json", async () => {
    const plan = join(tmp, "docs", "plans", "p.md");
    mkdirSync(join(tmp, "docs", "plans"), { recursive: true });
    writeFileSync(plan, "# p\n");
    mkdirSync(join(tmp, ".sentinal"), { recursive: true });
    writeFileSync(
      join(tmp, ".sentinal", "compact-state.json"),
      JSON.stringify({
        activePlan: plan,
        memoryContext: null,
        timestamp: "",
        cwd: tmp,
      }),
    );
    const { host, logs } = fakeHost();
    await onSessionCreated(deps(null, host), { sessionID: "s" });
    expect(logs.some(([, m]) => m.includes(`Resume with: /spec ${plan}`))).toBe(
      true,
    );
  });

  it("records AGENTS.md as loaded instructions", async () => {
    writeFileSync(join(tmp, "AGENTS.md"), "# a\n");
    const { host } = fakeHost();
    await onSessionCreated(deps(null, host), { sessionID: "s" });
    const spy = spies[3];
    expect(spy).toHaveBeenCalledTimes(1);
    const arg = spy.mock.calls[0][0] as Record<string, unknown>;
    expect(arg.file_path).toBe(join(tmp, "AGENTS.md"));
    expect(arg.session_id).toBe("s");
  });

  it("drains the offline observation queue once", async () => {
    spies[0].mockReturnValue(2);
    const drain = spyOn(ObservationQueue, "drain").mockResolvedValue({
      sent: 2,
    } as never);
    try {
      const { sidecar } = fakeSidecar();
      const { host } = fakeHost();
      const d = deps(sidecar, host);
      await onSessionCreated(d, { sessionID: "s" });
      expect(drain).toHaveBeenCalledTimes(1);
      expect(d.instance.draining).toBe(false);
      d.instance.draining = true;
      await onSessionCreated(d, { sessionID: "s2" });
      expect(drain).toHaveBeenCalledTimes(1);
    } finally {
      drain.mockRestore();
    }
  });

  it("works without a sidecar", async () => {
    const { host } = fakeHost();
    const d = deps(null, host);
    const state = await onSessionCreated(d, { sessionID: "s" });
    expect(d.registry.peek("s")).toBe(state);
  });
});

describe("onSessionAdopted", () => {
  it("ends the eager session, creates the real one and moves the state", async () => {
    const { sidecar, calls } = fakeSidecar();
    const { host } = fakeHost();
    const d = deps(sidecar, host);
    d.registry.get("opencode-9").touchedProjects.add("/foreign");
    const state = await onSessionAdopted(d, "opencode-9", "ses_real");
    expect(calls.order).toEqual(["end:opencode-9", "create:ses_real"]);
    expect(calls.ended[0]).toEqual({ id: "opencode-9", notification: false });
    expect(state.sessionID).toBe("ses_real");
    expect(state.touchedProjects.has("/foreign")).toBe(true);
    expect(d.registry.has("opencode-9")).toBe(false);
  });

  it("still creates the real session when ending the eager one fails", async () => {
    const { sidecar, calls } = fakeSidecar({ failEnd: true });
    const { host } = fakeHost();
    await onSessionAdopted(deps(sidecar, host), "opencode-1", "ses_r");
    expect(calls.created).toEqual(["ses_r"]);
  });

  it("is a no-op for the same id", async () => {
    const { sidecar, calls } = fakeSidecar();
    const { host } = fakeHost();
    await onSessionAdopted(deps(sidecar, host), "ses_a", "ses_a");
    expect(calls.order).toEqual([]);
  });
});

describe("onSessionDeleted", () => {
  it("calls disposePlugin with the deleted session's id only", async () => {
    const dispose = spyOn(disposeModule, "disposePlugin").mockResolvedValue();
    try {
      const { sidecar } = fakeSidecar();
      const { host } = fakeHost();
      const d = deps(sidecar, host);
      d.registry.get("ses_a");
      d.registry.get("ses_b");
      await onSessionDeleted(d, "ses_a");
      expect(dispose).toHaveBeenCalledTimes(1);
      const arg = dispose.mock.calls[0][0];
      expect(arg.sessionId).toBe("ses_a");
      expect(d.registry.has("ses_a")).toBe(false);
      expect(d.registry.has("ses_b")).toBe(true);
    } finally {
      dispose.mockRestore();
    }
  });

  it("ends only that session and keeps shared processes while others are active", async () => {
    const { sidecar, calls } = fakeSidecar({
      active: [{ id: "ses_b", projectPath: tmp, assistant: "opencode" }],
    });
    const { host } = fakeHost();
    await onSessionDeleted(deps(sidecar, host), "ses_a");
    expect(calls.ended).toEqual([{ id: "ses_a", notification: true }]);
    expect(stopped).toEqual([]);
  });

  it("stops dashboard and sidecar when it was the last active session", async () => {
    const { sidecar } = fakeSidecar({ active: [] });
    const { host } = fakeHost();
    await onSessionDeleted(deps(sidecar, host), "ses_a");
    expect(stopped).toEqual(["dashboard", "sidecar"]);
  });

  it("removes the legacy event-buffer.json from the root", async () => {
    mkdirSync(join(tmp, ".sentinal"), { recursive: true });
    const buf = join(tmp, ".sentinal", "event-buffer.json");
    writeFileSync(buf, "[]");
    const { host } = fakeHost();
    await onSessionDeleted(deps(null, host), "ses_a");
    expect(existsSync(buf)).toBe(false);
  });

  it("does not call disposePlugin without a sidecar", async () => {
    const dispose = spyOn(disposeModule, "disposePlugin").mockResolvedValue();
    try {
      const { host } = fakeHost();
      await onSessionDeleted(deps(null, host), "ses_a");
      expect(dispose).not.toHaveBeenCalled();
    } finally {
      dispose.mockRestore();
    }
  });
});
