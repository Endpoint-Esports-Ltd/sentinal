import { describe, expect, it } from "bun:test";
import toolHooks from "../__fixtures__/v2/tool-hooks.json";
import {
  normalizeInput,
  normalizeToolName,
  resultExitCode,
  resultText,
} from "./normalize.js";

describe("normalizeToolName (F5e)", () => {
  it("maps V2 names onto the V1 vocabulary", () => {
    expect(normalizeToolName("shell")).toBe("bash");
    expect(normalizeToolName("subagent")).toBe("task");
    expect(normalizeToolName("edit")).toBe("edit");
    expect(normalizeToolName("read")).toBe("read");
  });
});

describe("normalizeInput (F5e)", () => {
  it("copies path to filePath and keeps the other keys", () => {
    const input = toolHooks.beforeEdit.input;
    const out = normalizeInput(input);
    expect(out).toEqual({ ...input, filePath: input.path });
    // never mutates the host's object
    expect(input).not.toHaveProperty("filePath");
  });

  it("keeps an explicit filePath and tolerates non-objects", () => {
    expect(normalizeInput({ path: "/a", filePath: "/b" }).filePath).toBe("/b");
    expect(normalizeInput(undefined)).toEqual({});
    expect(normalizeInput("x")).toEqual({});
    expect(normalizeInput(["a"])).toEqual({});
  });
});

describe("resultExitCode (F5d)", () => {
  it("reads metadata.exit, else output.exitCode", () => {
    expect(resultExitCode(toolHooks.afterShellExit3.result)).toBe(3);
    expect(resultExitCode(toolHooks.afterShellExit0.result)).toBe(0);
    expect(resultExitCode({ output: { exitCode: 7 } })).toBe(7);
    expect(resultExitCode(toolHooks.afterEditCompleted.result)).toBeUndefined();
    expect(
      resultExitCode(toolHooks.afterShellBackground.result),
    ).toBeUndefined();
    expect(resultExitCode(undefined)).toBeUndefined();
  });
});

describe("resultText", () => {
  it("uses the shell's output.output", () => {
    expect(resultText(toolHooks.afterShellExit3.result)).toBe(
      "probe-out\nprobe-err\n",
    );
  });

  it("joins text content otherwise", () => {
    expect(resultText(toolHooks.afterEditCompleted.result)).toBe(
      "Edited target.txt (1 replacement)",
    );
    expect(
      resultText({
        content: [
          { type: "text", text: "a" },
          { type: "file", uri: "x", mime: "y" },
          { type: "text", text: "b" },
        ],
      }),
    ).toBe("a\nb");
    expect(resultText({ content: "plain" })).toBe("plain");
    expect(resultText({ output: "str" })).toBe("str");
    expect(resultText(undefined)).toBe("");
  });
});
