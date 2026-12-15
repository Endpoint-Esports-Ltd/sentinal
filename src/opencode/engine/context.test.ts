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
import type { Notification } from "../../memory/types.js";
import type { EngineHost } from "./host.js";
import { resolvePluginRoots } from "./helpers.js";
import { SessionRegistry } from "./state.js";
import {
  systemBlocks,
  type ContextDeps,
  type ContextSidecar,
} from "./context.js";

const DEFAULT_ROUTING = {
  planning: "opus",
  implementation: "sonnet",
  verification: "sonnet",
  plan_reviewer: "sonnet",
  spec_reviewer: "sonnet",
};

function notification(id: number, projectPath: string): Notification {
  return {
    id,
    type: "warning",
    title: `Note ${id}`,
    message: "something happened",
    read: false,
    createdAt: Date.now(),
    projectPath,
    specId: null,
    source: "spec-notify",
  } as unknown as Notification;
}

interface Calls {
  listed: number;
  marked: number[];
}

function fakeSidecar(
  opts: { notes?: Notification[]; routing?: Record<string, string> } = {},
): { sidecar: ContextSidecar; calls: Calls } {
  const calls: Calls = { listed: 0, marked: [] };
  const sidecar = {
    listSessionNotifications: async () => {
      calls.listed++;
      return opts.notes ?? [];
    },
    markNotificationRead: async (id: number) => {
      calls.marked.push(id);
    },
    getModelRouting: async () => opts.routing ?? DEFAULT_ROUTING,
  };
  return { sidecar: sidecar as unknown as ContextSidecar, calls };
}

const host: EngineHost = {
  log: () => {},
  sessionMessages: async () => null,
};

let tmp: string;

function deps(
  sidecar: ContextSidecar | null,
  registry = new SessionRegistry(),
): ContextDeps {
  return {
    sidecar,
    host,
    roots: resolvePluginRoots(tmp, tmp),
    registry,
  };
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "engine-context-")));
});
afterEach(() => {
  rmSync(tmp, { recursive: true, force: true });
});

describe("systemBlocks", () => {
  it("re-injects the notification digest every turn but marks read once", async () => {
    const d0 = deps(null);
    const identity = d0.roots.identity;
    const { sidecar, calls } = fakeSidecar({
      notes: [notification(7, identity)],
    });
    const d = deps(sidecar);
    const first = await systemBlocks(d, "s1");
    const second = await systemBlocks(d, "s1");
    const digest = first.find((b) => b.includes("Note 7"));
    expect(digest).toBeDefined();
    expect(second).toContain(digest!);
    expect(calls.listed).toBe(1);
    expect(calls.marked).toEqual([7]);
  });

  it("computes the digest per session", async () => {
    const identity = deps(null).roots.identity;
    const { sidecar, calls } = fakeSidecar({
      notes: [notification(3, identity)],
    });
    const d = deps(sidecar);
    await systemBlocks(d, "a");
    await systemBlocks(d, "b");
    expect(calls.listed).toBe(2);
  });

  it("includes foreign rules and queued hints from the session state", async () => {
    const registry = new SessionRegistry();
    registry.get("s1").foreignContext.queueHint("[hint] remember X");
    const blocks = await systemBlocks(deps(null, registry), "s1");
    expect(blocks.some((b) => b.includes("remember X"))).toBe(true);
  });

  it("adds the active plan line", async () => {
    const plans = join(tmp, "docs", "plans");
    mkdirSync(plans, { recursive: true });
    writeFileSync(
      join(plans, "2026-01-01-x.md"),
      "# X\nStatus: IN_PROGRESS\nType: Feature\n\n## Progress Tracking\n\n- [x] Task 1: One\n- [ ] Task 2: Two\n",
    );
    const blocks = await systemBlocks(deps(null), "s1");
    const line = blocks.find((b) => b.startsWith("[Sentinal] Active plan:"));
    expect(line).toContain("Status: IN_PROGRESS");
    expect(line).toContain("Task: Two");
    expect(line).toContain("Progress: 1/2");
  });

  it("adds model routing only when non-default", async () => {
    const def = await systemBlocks(deps(fakeSidecar().sidecar), "s1");
    expect(def.some((b) => b.includes("Model routing"))).toBe(false);
    const custom = await systemBlocks(
      deps(
        fakeSidecar({ routing: { ...DEFAULT_ROUTING, planning: "sonnet" } })
          .sidecar,
      ),
      "s1",
    );
    expect(custom.some((b) => b.includes("Model routing"))).toBe(true);
  });

  it("never throws when the sidecar fails", async () => {
    const sidecar = {
      listSessionNotifications: async () => {
        throw new Error("down");
      },
      markNotificationRead: async () => {},
      getModelRouting: async () => {
        throw new Error("down");
      },
    } as unknown as ContextSidecar;
    expect(await systemBlocks(deps(sidecar), "s1")).toEqual([]);
  });
});
