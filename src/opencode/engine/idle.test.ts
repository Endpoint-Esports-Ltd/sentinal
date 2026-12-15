import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findActivePlan } from "../../spec/detect.js";
import type { EngineHost, HostSession } from "./host.js";
import { resolvePluginRoots } from "./helpers.js";
import { SessionRegistry } from "./state.js";
import {
  autocontinue,
  idleDecision,
  type IdleDeps,
  type IdleSidecar,
} from "./idle.js";

interface Calls {
  touched: string[];
  aliveAsked: string[];
}

function fakeSidecar(
  opts: {
    owner?: string | null;
    specId?: string;
    alive?: boolean;
    tdd?: Array<{ filePath: string; state: string; projectPath?: string }>;
    spec?: unknown;
  } = {},
): { sidecar: IdleSidecar; calls: Calls } {
  const calls: Calls = { touched: [], aliveAsked: [] };
  const sidecar = {
    touchSession: async (id: string) => {
      calls.touched.push(id);
    },
    getCurrentSpec: async () =>
      opts.spec !== undefined
        ? opts.spec
        : opts.specId
          ? { id: opts.specId, sessionId: opts.owner ?? null }
          : null,
    isSessionAlive: async (id: string) => {
      calls.aliveAsked.push(id);
      return opts.alive === true;
    },
    listActiveTddStates: async () => opts.tdd ?? [],
  };
  return { sidecar: sidecar as unknown as IdleSidecar, calls };
}

let tmp: string;

function host(sessions?: HostSession[]): EngineHost {
  return {
    log: () => {},
    sessionMessages: async () => null,
    ...(sessions ? { listSessions: async () => sessions } : {}),
  };
}

function deps(sidecar: IdleSidecar | null, h: EngineHost = host()): IdleDeps {
  return {
    sidecar,
    host: h,
    roots: resolvePluginRoots(tmp, tmp),
    registry: new SessionRegistry(),
  };
}

function writePlan(status = "IN_PROGRESS"): { file: string; id: string } {
  const plans = join(tmp, "docs", "plans");
  mkdirSync(plans, { recursive: true });
  const file = join(plans, "2026-01-01-x.md");
  writeFileSync(
    file,
    `# X\nStatus: ${status}\nType: Feature\n\n## Progress Tracking\n\n- [x] Task 1: One\n- [ ] Task 2: Two\n`,
  );
  const active = findActivePlan(tmp);
  return { file, id: active?.spec.id ?? "" };
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "engine-idle-")));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("idleDecision", () => {
  it("allows when there is no active plan", async () => {
    const d = await idleDecision(deps(fakeSidecar().sidecar), "s1");
    expect(d.block).toBe(false);
  });

  it("blocks for an owned IN_PROGRESS plan, with a fingerprint", async () => {
    const plan = writePlan();
    const { sidecar, calls } = fakeSidecar({ specId: plan.id, owner: "s1" });
    const d = await idleDecision(deps(sidecar), "s1");
    expect(d.block).toBe(true);
    expect(d.reason).toBeTruthy();
    expect(d.fingerprint).toBe(`${plan.file}|IN_PROGRESS|1/2`);
    expect(calls.touched).toEqual(["s1"]);
  });

  it("does not block for another live session's plan (sidecar liveness)", async () => {
    const plan = writePlan();
    const { sidecar, calls } = fakeSidecar({
      specId: plan.id,
      owner: "other",
      alive: true,
    });
    const d = await idleDecision(deps(sidecar), "s1");
    expect(d.block).toBe(false);
    expect(calls.aliveAsked).toEqual(["other"]);
  });

  it("does not block for another live session's plan (injected probe)", async () => {
    const plan = writePlan();
    const { sidecar } = fakeSidecar({ specId: plan.id, owner: "other" });
    const d = await idleDecision(deps(sidecar), "s1", {
      livenessProbe: (id) => id === "other",
    });
    expect(d.block).toBe(false);
  });

  it("uses host.listSessions for liveness when no probe is given", async () => {
    const plan = writePlan();
    const { sidecar, calls } = fakeSidecar({ specId: plan.id, owner: "other" });
    const h = host([{ id: "other", updatedAt: Date.now() }]);
    const d = await idleDecision(deps(sidecar, h), "s1");
    expect(d.block).toBe(false);
    expect(calls.aliveAsked).toEqual([]);
  });

  it("blocks for a dead owner's plan", async () => {
    const plan = writePlan();
    const { sidecar } = fakeSidecar({
      specId: plan.id,
      owner: "other",
      alive: false,
    });
    expect((await idleDecision(deps(sidecar), "s1")).block).toBe(true);
  });

  it("never vouches for an owner of a different spec (fail-safe block)", async () => {
    writePlan();
    const { sidecar } = fakeSidecar({
      specId: "some-other-plan",
      owner: "other",
      alive: true,
    });
    expect((await idleDecision(deps(sidecar), "s1")).block).toBe(true);
  });

  it("does not block while background work is listed", async () => {
    const plan = writePlan();
    const { sidecar } = fakeSidecar({ specId: plan.id, owner: "s1" });
    const d = await idleDecision(deps(sidecar), "s1", {
      background: ["shell-1"],
    });
    expect(d.block).toBe(false);
  });

  it("fail-safe blocks without a sidecar", async () => {
    writePlan();
    expect((await idleDecision(deps(null), "s1")).block).toBe(true);
  });
});

describe("autocontinue", () => {
  it("continues with nothing without a sidecar", async () => {
    expect(await autocontinue(deps(null), "s1")).toEqual({
      shouldContinue: true,
      context: [],
    });
  });

  it("pauses on a RED row of a foreign project the session touched", async () => {
    const d = deps(
      fakeSidecar({
        tdd: [
          {
            filePath: "/elsewhere/a.ts",
            state: "RED_CONFIRMED",
            projectPath: "/elsewhere",
          },
        ],
      }).sidecar,
    );
    expect((await autocontinue(d, "s1")).shouldContinue).toBe(true);
    d.registry.get("s1").touchedProjects.add("/elsewhere");
    expect((await autocontinue(d, "s1")).shouldContinue).toBe(false);
  });

  it("never throws", async () => {
    const sidecar = {
      listActiveTddStates: async () => {
        throw new Error("down");
      },
    } as unknown as IdleSidecar;
    expect(await autocontinue(deps(sidecar), "s1")).toEqual({
      shouldContinue: true,
      context: [],
    });
  });
});
