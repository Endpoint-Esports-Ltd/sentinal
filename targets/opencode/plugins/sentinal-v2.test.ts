import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// Import the .ts source explicitly (a stale built artifact must not shadow it).
import * as pluginModule from "./sentinal-v2.ts";
import { SidecarClient } from "../../../src/sidecar/client.js";

/**
 * V2 plugin load smoke: `setup` resolves with a fake ctx, registers hooks,
 * and never throws — even when a ctx domain explodes (Risk 1). Runs under a
 * temp SENTINAL_HOME with a stub `sentinal` binary, so nothing real spawns.
 */

let home: string;
let dir: string;
let prevHome: string | undefined;

beforeAll(() => {
  prevHome = process.env.SENTINAL_HOME;
  home = realpathSync(mkdtempSync(join(tmpdir(), "sentinal-v2-home-")));
  dir = realpathSync(mkdtempSync(join(tmpdir(), "sentinal-v2-loc-")));
  mkdirSync(join(home, "bin"), { recursive: true });
  const stub = join(home, "bin", "sentinal");
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  chmodSync(stub, 0o755);
  process.env.SENTINAL_HOME = home;
});

afterAll(() => {
  if (prevHome === undefined) delete process.env.SENTINAL_HOME;
  else process.env.SENTINAL_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
  rmSync(dir, { recursive: true, force: true });
});

function fakeCtx(
  o: { sessionHookThrows?: boolean; noLocation?: boolean } = {},
) {
  const hooks: string[] = [];
  const reg = { dispose: async () => {} };
  const ctx = {
    ...(o.noLocation ? {} : { location: { directory: dir } }),
    tool: {
      hook: async (name: string) => {
        hooks.push(`tool:${name}`);
        return reg;
      },
      transform: async () => reg,
    },
    session: {
      hook: async (name: string) => {
        if (o.sessionHookThrows) throw new Error("session.hook exploded");
        hooks.push(`session:${name}`);
        return reg;
      },
    },
    event: {
      subscribe: ({ signal }: { signal?: AbortSignal } = {}) => ({
        async *[Symbol.asyncIterator]() {
          // An idle stream: no events, ends when setup's cleanup aborts.
          await new Promise<void>((r) =>
            signal?.addEventListener("abort", () => r()),
          );
          yield* [];
        },
      }),
    },
    mcp: { transform: async () => reg },
  };
  return { ctx: ctx as never, hooks };
}

async function setupWith(ctx: never) {
  const fake = new Proxy(
    {},
    {
      get: (_t, k) => (k === "then" ? undefined : async () => null),
    },
  ) as unknown as SidecarClient;
  const spy = spyOn(SidecarClient, "connectWithRetry").mockResolvedValue(fake);
  try {
    return await pluginModule.default.setup(ctx);
  } finally {
    spy.mockRestore();
  }
}

describe("sentinal-v2 plugin (load smoke)", () => {
  it("exports exactly one thing: the default {id, setup} object", () => {
    expect(Object.keys(pluginModule)).toEqual(["default"]);
    expect(pluginModule.default.id).toBe("sentinal");
    expect(typeof pluginModule.default.setup).toBe("function");
  });

  it("setup resolves, connects the sidecar and registers hooks", async () => {
    const { ctx, hooks } = fakeCtx();
    const spy = spyOn(SidecarClient, "connectWithRetry").mockResolvedValue(
      null as unknown as SidecarClient,
    );
    let cleanup: unknown;
    try {
      cleanup = await pluginModule.default.setup(ctx);
      expect(spy).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
    expect(hooks).toEqual(
      expect.arrayContaining([
        "tool:execute.before",
        "tool:execute.after",
        "session:context",
        "session:compaction",
        "session:experimental.idle",
      ]),
    );
    expect(typeof cleanup).toBe("function");
    await (cleanup as () => Promise<void>)();
  }, 30_000);

  it("setup resolves when ctx.session.hook throws", async () => {
    const { ctx, hooks } = fakeCtx({ sessionHookThrows: true });
    const cleanup = await setupWith(ctx);
    expect(hooks).toContain("tool:execute.before");
    expect(typeof cleanup).toBe("function");
    await (cleanup as () => Promise<void>)();
  }, 30_000);

  it("setup never throws, even without a location", async () => {
    const { ctx } = fakeCtx({ noLocation: true });
    const cleanup = await setupWith(ctx);
    expect(typeof cleanup).toBe("function");
    await (cleanup as () => Promise<void>)();
  }, 30_000);
});
