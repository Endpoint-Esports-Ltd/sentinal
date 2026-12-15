import { describe, it, expect, beforeEach, afterEach, spyOn } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as postCompactModule from "../../hooks/post-compact.js";
import type { EngineHost } from "./host.js";
import { resolvePluginRoots, type PluginRoots } from "./helpers.js";
import { SessionRegistry } from "./state.js";
import {
  compactionContext,
  type CompactionDeps,
  type CompactionSidecar,
} from "./compaction.js";

interface Calls {
  synced: Array<{ plan: string; project: string; session?: string }>;
  restored: Array<{ project: string; workspace?: string }>;
}

function fakeSidecar(
  opts: { memory?: string | null; failRestore?: boolean } = {},
): { sidecar: CompactionSidecar; calls: Calls } {
  const calls: Calls = { synced: [], restored: [] };
  const sidecar = {
    syncSpec: async (plan: string, project: string, session?: string) => {
      calls.synced.push({ plan, project, session });
    },
    restoreContext: async (
      project: string,
      _sq?: string,
      workspace?: string,
    ) => {
      if (opts.failRestore) throw new Error("down");
      calls.restored.push({ project, workspace });
      return { hasMemory: !!opts.memory, markdown: opts.memory ?? "" };
    },
    getCompactionConfig: async () => ({ reserved: 10000 }),
  };
  return { sidecar: sidecar as unknown as CompactionSidecar, calls };
}

const host: EngineHost = {
  log: () => {},
  sessionMessages: async () => null,
};

let tmp: string;
let spies: Array<ReturnType<typeof spyOn>>;

function deps(
  sidecar: CompactionSidecar | null,
  roots: PluginRoots = resolvePluginRoots(tmp, tmp),
): CompactionDeps {
  return { sidecar, host, roots, registry: new SessionRegistry() };
}

function writePlan(): string {
  const plans = join(tmp, "docs", "plans");
  mkdirSync(plans, { recursive: true });
  const file = join(plans, "2026-01-01-x.md");
  writeFileSync(
    file,
    "# X\nStatus: IN_PROGRESS\nType: Feature\n\n## Progress Tracking\n\n- [x] Task 1: One\n- [ ] Task 2: Two\n",
  );
  return file;
}

beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "engine-compaction-")));
  spies = [
    spyOn(postCompactModule, "processPostCompact").mockResolvedValue(
      undefined as never,
    ),
  ];
});
afterEach(() => {
  for (const s of spies) s.mockRestore();
  rmSync(tmp, { recursive: true, force: true });
});

describe("compactionContext", () => {
  it("writes compact-state.json to the workspace root and returns spec + memory context", async () => {
    const plan = writePlan();
    const { sidecar, calls } = fakeSidecar({ memory: "## Memory\nremembered" });
    const d = deps(sidecar);
    const ctx = await compactionContext(d, "s1");

    const statePath = join(tmp, ".sentinal", "compact-state.json");
    expect(existsSync(statePath)).toBe(true);
    const state = JSON.parse(readFileSync(statePath, "utf-8"));
    expect(state.activePlan).toBe(plan);
    expect(state.memoryContext).toBe("## Memory\nremembered");
    expect(state.cwd).toBe(tmp);

    expect(calls.synced).toEqual([
      { plan, project: d.roots.identity, session: "s1" },
    ]);
    expect(calls.restored[0]?.workspace).toBe(d.roots.workspace);

    const joined = ctx.join("\n");
    expect(joined).toContain("## Active Spec State");
    expect(joined).toContain("**Current Task:** Task 2: Two");
    expect(joined).toContain("remembered");
    expect(postCompactModule.processPostCompact).toHaveBeenCalledTimes(1);
  });

  it("skips the state file without a writable root", async () => {
    const roots = { ...resolvePluginRoots(tmp, tmp), root: null };
    await compactionContext(deps(null, roots), "s1");
    expect(existsSync(join(tmp, ".sentinal", "compact-state.json"))).toBe(
      false,
    );
  });

  it("survives a sidecar failure", async () => {
    writePlan();
    const ctx = await compactionContext(
      deps(fakeSidecar({ failRestore: true }).sidecar),
      "s1",
    );
    expect(ctx.join("\n")).toContain("## Active Spec State");
  });

  it("returns nothing without a plan or memory", async () => {
    expect(await compactionContext(deps(null), "s1")).toEqual([]);
  });
});
