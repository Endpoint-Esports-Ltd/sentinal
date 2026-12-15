import { describe, it, expect, spyOn } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as fileLog from "../../utils/file-log.js";
import {
  debugLog,
  errorMessage,
  type EngineHost,
  type ToolCall,
  type ToolFailure,
  type ToolResult,
} from "./host.js";

describe("host types", () => {
  it("a minimal host needs only log + sessionMessages", async () => {
    const logs: string[] = [];
    const host: EngineHost = {
      log: (level, message) => {
        logs.push(`${level}:${message}`);
      },
      sessionMessages: async () => null,
    };
    await host.log("warn", "x");
    expect(logs).toEqual(["warn:x"]);
    expect(await host.sessionMessages("s")).toBeNull();
    expect(host.listSessions).toBeUndefined();
    expect(host.notifyModel).toBeUndefined();
  });

  it("normalized tool shapes carry no host objects", () => {
    const call: ToolCall = {
      tool: "edit",
      sessionID: "s",
      callID: "c",
      args: { filePath: "/a.ts" },
    };
    const result: ToolResult = {
      tool: "bash",
      sessionID: "s",
      callID: "c",
      args: { command: "bun test" },
      output: "1 fail",
      metadata: {},
      exitCode: 1,
    };
    const failure: ToolFailure = {
      tool: "edit",
      sessionID: "s",
      partID: "prt_1",
      error: "oldString not found",
      input: { filePath: "/a.ts" },
      interrupted: false,
    };
    expect([call.tool, result.exitCode, failure.partID]).toEqual([
      "edit",
      1,
      "prt_1",
    ]);
  });

  it("the source never names a V1 or V2 host object", () => {
    const src = readFileSync(join(import.meta.dir, "host.ts"), "utf-8");
    for (const banned of ["@opencode", "PluginContext", "client.app", "ctx."])
      expect(src).not.toContain(banned);
  });
});

describe("debugLog", () => {
  it("writes to the plugin debug log", () => {
    const spy = spyOn(fileLog, "logToFile").mockImplementation(() => {});
    try {
      debugLog("hello");
      expect(spy).toHaveBeenCalledWith(fileLog.PLUGIN_LOG_FILE, "hello");
    } finally {
      spy.mockRestore();
    }
  });

  it("never throws", () => {
    const spy = spyOn(fileLog, "logToFile").mockImplementation(() => {
      throw new Error("disk full");
    });
    try {
      expect(() => debugLog("x")).not.toThrow();
    } finally {
      spy.mockRestore();
    }
  });
});

describe("errorMessage", () => {
  it("uses Error.message, else String()", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("plain")).toBe("plain");
    expect(errorMessage(42)).toBe("42");
  });
});
