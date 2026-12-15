import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import sessionApi from "../__fixtures__/v2/session-api.json";
import sessionHooks from "../__fixtures__/v2/session-hooks.json";
import * as hostModule from "../engine/host.js";
import { aggregateTokenUsage } from "../../sessions/token-usage.js";
import { createV2Host } from "./host.js";
import type { V2Ctx } from "./types.js";

let logSpy: ReturnType<typeof spyOn>;
let logged: string[];

beforeEach(() => {
  logged = [];
  logSpy = spyOn(hostModule, "debugLog").mockImplementation((m: string) => {
    logged.push(m);
  });
});
afterEach(() => logSpy.mockRestore());

function ctx(session: Record<string, unknown>): V2Ctx {
  return { location: { directory: "/sandbox/work" }, session } as V2Ctx;
}

describe("createV2Host", () => {
  it("logs to the plugin debug log with a level prefix", async () => {
    await createV2Host(ctx({})).log("warn", "hello");
    expect(logged).toEqual(["[warn] hello"]);
  });

  it("maps ctx.session.context to SessionMessage (F9)", async () => {
    const calls: unknown[] = [];
    const host = createV2Host(
      ctx({
        context: async (input: unknown) => {
          calls.push(input);
          return sessionApi.sessionContext;
        },
      }),
    );
    const messages = await host.sessionMessages("ses_1");
    expect(calls).toEqual([{ sessionID: "ses_1" }]);
    expect(messages).toEqual([
      { info: { role: "user" } },
      {
        info: {
          role: "assistant",
          modelID: "probe",
          providerID: "fake",
          tokens: {
            input: 100,
            output: 10,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
      },
      {
        info: {
          role: "assistant",
          modelID: "probe",
          providerID: "fake",
          tokens: {
            input: 100,
            output: 10,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          },
        },
      },
    ]);
    // The engine's consumer accepts the mapped shape.
    expect(aggregateTokenUsage(messages!)).toBeTruthy();
  });

  it("skips non-chat messages and answers null when unavailable", async () => {
    const host = createV2Host(
      ctx({
        context: async () => [{ type: "synthetic", id: "m" }, null],
      }),
    );
    expect(await host.sessionMessages("s")).toEqual([]);
    expect(await createV2Host(ctx({})).sessionMessages("s")).toBeNull();
    const throwing = createV2Host(
      ctx({
        context: async () => {
          throw new Error("boom");
        },
      }),
    );
    expect(await throwing.sessionMessages("s")).toBeNull();
  });

  it("maps ctx.session.list (time.updated, parentID)", async () => {
    const host = createV2Host(
      ctx({
        list: async () => ({
          ...sessionApi.sessionListPage,
          data: [
            ...sessionApi.sessionListPage.data,
            sessionApi.sessionGetChild,
          ],
        }),
      }),
    );
    const sessions = await host.listSessions!();
    const first = sessionApi.sessionListPage.data[0]!;
    expect(sessions![0]).toEqual({
      id: first.id,
      updatedAt: first.time.updated,
      parentID: null,
    });
    expect(sessions!.at(-1)).toEqual({
      id: sessionApi.sessionGetChild.id,
      updatedAt: sessionApi.sessionGetChild.time.updated,
      parentID: sessionApi.sessionGetChild.parentID,
    });
    expect(await createV2Host(ctx({})).listSessions!()).toBeNull();
  });

  it("delivers model text through ctx.session.synthetic", async () => {
    const calls: unknown[] = [];
    const host = createV2Host(
      ctx({
        synthetic: async (input: unknown) => {
          calls.push(input);
          return sessionHooks.syntheticResult.r;
        },
      }),
    );
    expect(await host.notifyModel!("ses_1", "[Sentinal] x")).toBe(true);
    expect(calls).toEqual([{ sessionID: "ses_1", text: "[Sentinal] x" }]);
    const failing = createV2Host(
      ctx({
        synthetic: async () => {
          throw new Error("nope");
        },
      }),
    );
    expect(await failing.notifyModel!("s", "t")).toBe(false);
    expect(await createV2Host(ctx({})).notifyModel!("s", "t")).toBe(false);
  });
});
