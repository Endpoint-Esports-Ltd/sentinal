import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SidecarClient } from "../../sidecar/client.js";
import { ObservationQueue } from "../../sidecar/observation-queue.js";
import { createSentinalEngine } from "./engine.js";
import type { EngineHost } from "./host.js";

function fakeHost(): EngineHost & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    log: (level, message) => {
      lines.push(`${level}: ${message}`);
    },
    sessionMessages: async () => null,
  };
}

function fakeSidecar() {
  const created: string[] = [];
  return {
    created,
    createSession: async (s: { id: string }) => {
      created.push(s.id);
    },
    endSession: async () => {},
    getActiveSessions: async () => [],
    addObservation: async () => {},
  };
}

describe("createSentinalEngine", () => {
  let dir: string;
  let home: string;
  const prevHome = process.env.SENTINAL_HOME;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "sentinal-engine-")));
    home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    process.env.SENTINAL_HOME = home;
  });

  afterEach(() => {
    if (prevHome === undefined) delete process.env.SENTINAL_HOME;
    else process.env.SENTINAL_HOME = prevHome;
    rmSync(dir, { recursive: true, force: true });
  });

  it("should resolve never-empty roots from the location", () => {
    const engine = createSentinalEngine({
      directory: dir,
      worktree: dir,
      host: fakeHost(),
      sessionMode: "v2-real",
    });
    expect(engine.roots.identity.length).toBeGreaterThan(0);
    expect(engine.roots.workspace.length).toBeGreaterThan(0);
    expect(engine.deps.sidecar).toBeNull();
  });

  it("should create an eager placeholder session in v1-eager mode", async () => {
    const sc = fakeSidecar();
    const spy = spyOn(SidecarClient, "connectWithRetry").mockResolvedValue(
      sc as never,
    );
    const pending = spyOn(ObservationQueue, "pending").mockReturnValue(0);
    try {
      const engine = createSentinalEngine({
        directory: dir,
        worktree: dir,
        host: fakeHost(),
        sessionMode: "v1-eager",
        autoStart: false,
      });
      await engine.init();
      expect(spy).toHaveBeenCalled();
      expect(pending).toHaveBeenCalled();
      expect(engine.deps.sidecar).toBe(sc as never);
      expect(engine.currentSessionID()).toMatch(/^opencode-\d+$/);
      expect(sc.created).toEqual([engine.currentSessionID()!]);
    } finally {
      spy.mockRestore();
      pending.mockRestore();
    }
  });

  it("should not create any session at init in v2-real mode", async () => {
    const sc = fakeSidecar();
    const spy = spyOn(SidecarClient, "connectWithRetry").mockResolvedValue(
      sc as never,
    );
    const pending = spyOn(ObservationQueue, "pending").mockReturnValue(0);
    try {
      const engine = createSentinalEngine({
        directory: dir,
        worktree: dir,
        host: fakeHost(),
        sessionMode: "v2-real",
        autoStart: false,
      });
      await engine.init();
      expect(spy).toHaveBeenCalled();
      expect(engine.currentSessionID()).toBeNull();
      expect(sc.created).toEqual([]);
    } finally {
      spy.mockRestore();
      pending.mockRestore();
    }
  });

  it("should skip the sidecar when memory is disabled in config.json", async () => {
    writeFileSync(
      join(home, "config.json"),
      JSON.stringify({ memory: { enabled: false } }),
    );
    const spy = spyOn(SidecarClient, "connectWithRetry").mockResolvedValue(
      fakeSidecar() as never,
    );
    try {
      const host = fakeHost();
      const engine = createSentinalEngine({
        directory: dir,
        worktree: dir,
        host,
        sessionMode: "v2-real",
        autoStart: false,
      });
      await engine.init();
      expect(spy).not.toHaveBeenCalled();
      expect(engine.deps.sidecar).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("should never reject init when the sidecar connect throws", async () => {
    const spy = spyOn(SidecarClient, "connectWithRetry").mockRejectedValue(
      new Error("boom"),
    );
    try {
      const engine = createSentinalEngine({
        directory: dir,
        worktree: dir,
        host: fakeHost(),
        sessionMode: "v1-eager",
        autoStart: false,
      });
      await engine.init();
      expect(spy).toHaveBeenCalled();
      expect(engine.deps.sidecar).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });

  it("should never stop the shared sidecar/dashboard on session delete in v2-real mode", async () => {
    const sc = fakeSidecar();
    const ended: string[] = [];
    const spy = spyOn(SidecarClient, "connectWithRetry").mockResolvedValue({
      ...sc,
      endSession: async (id: string) => {
        ended.push(id);
      },
    } as never);
    const pending = spyOn(ObservationQueue, "pending").mockReturnValue(0);
    try {
      const engine = createSentinalEngine({
        directory: dir,
        worktree: dir,
        host: fakeHost(),
        sessionMode: "v2-real",
        autoStart: false,
      });
      await engine.init();
      expect(spy).toHaveBeenCalled();
      const stops: string[] = [];
      // No override: v2-real must pick no-op shared-process controls itself.
      const killSpy = spyOn(process, "kill").mockImplementation(((
        pid: number,
        sig?: string | number,
      ) => {
        stops.push(`${pid}:${String(sig)}`);
        return true;
      }) as never);
      try {
        // A pid file that would be SIGTERMed by the default controls.
        writeFileSync(join(home, "sidecar.pid"), "999999");
        await engine.sessionDeleted("ses_x");
      } finally {
        killSpy.mockRestore();
      }
      expect(ended).toEqual(["ses_x"]);
      expect(stops).toEqual([]);
    } finally {
      spy.mockRestore();
      pending.mockRestore();
    }
  });

  it("should track the current session through created/adopted in v1-eager mode", async () => {
    const engine = createSentinalEngine({
      directory: dir,
      worktree: dir,
      host: fakeHost(),
      sessionMode: "v1-eager",
      autoStart: false,
    });
    engine.setCurrentSessionID("opencode-1");
    await engine.sessionCreated({ sessionID: "ses_real" });
    expect(engine.currentSessionID()).toBe("ses_real");
    expect(engine.deps.registry.has("ses_real")).toBe(true);
  });

  it("should expose keyed systemEntries matching systemBlocks", async () => {
    const engine = createSentinalEngine({
      directory: dir,
      worktree: dir,
      host: fakeHost(),
      sessionMode: "v2-real",
      autoStart: false,
    });
    engine.deps.registry.get("s1").foreignContext.queueHint("[hint] a");
    const entries = await engine.systemEntries("s1");
    expect(entries).toEqual([{ key: "sentinal-hints", text: "[hint] a" }]);
    expect(await engine.systemEntries("s1")).toEqual([]);
    engine.deps.registry.get("s1").foreignContext.queueHint("[hint] b");
    expect(await engine.systemBlocks("s1")).toEqual(["[hint] b"]);
  });
});
