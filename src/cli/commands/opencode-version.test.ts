import { describe, it, expect } from "bun:test";
import {
  compareVersions,
  detectClaudeCodeVersion,
  detectOpenCodeMajor,
  detectOpenCodeVersion,
  isSupportedOpenCode,
  MIN_CLAUDE_CODE,
  MIN_OPENCODE_V2,
  parseOpenCodeVersion,
  type VersionRunner,
} from "./opencode-version.js";

function runner(stdout: string, exitCode = 0): VersionRunner {
  return () => ({ ok: exitCode === 0, stdout, stderr: "", exitCode });
}

const missing: VersionRunner = () => {
  throw new Error("ENOENT: opencode not found");
};

describe("parseOpenCodeVersion", () => {
  it("parses a bare semver", () => {
    expect(parseOpenCodeVersion("2.5.1")).toBe("2.5.1");
  });
  it("parses prefixed output", () => {
    expect(parseOpenCodeVersion("opencode 2.5.1\n")).toBe("2.5.1");
    expect(parseOpenCodeVersion("opencode v1.19.6")).toBe("1.19.6");
  });
  it("returns null for unparsable text", () => {
    expect(parseOpenCodeVersion("dev build")).toBeNull();
    expect(parseOpenCodeVersion("")).toBeNull();
  });
});

describe("detectOpenCodeVersion", () => {
  it("returns the full version string", () => {
    expect(detectOpenCodeVersion(runner("2.5.1"))).toBe("2.5.1");
  });
  it("returns null on a non-zero exit", () => {
    expect(detectOpenCodeVersion(runner("2.5.1", 1))).toBeNull();
  });
  it("returns null when the binary is missing", () => {
    expect(detectOpenCodeVersion(missing)).toBeNull();
  });
  it("invokes `opencode --version`", () => {
    let argv: string[] = [];
    detectOpenCodeVersion((cmd) => {
      argv = cmd;
      return { ok: true, stdout: "1.19.6", stderr: "", exitCode: 0 };
    });
    expect(argv).toEqual(["opencode", "--version"]);
  });
});

describe("detectOpenCodeMajor", () => {
  it("returns 2 for 2.5.1", () => {
    expect(detectOpenCodeMajor(runner("2.5.1"))).toBe(2);
  });
  it("returns 1 for 1.19.6", () => {
    expect(detectOpenCodeMajor(runner("1.19.6"))).toBe(1);
  });
  it("returns null when the binary is missing", () => {
    expect(detectOpenCodeMajor(missing)).toBeNull();
  });
  it("returns null for unparsable output or an unknown major", () => {
    expect(detectOpenCodeMajor(runner("garbage"))).toBeNull();
    expect(detectOpenCodeMajor(runner("0.9.0"))).toBeNull();
    expect(detectOpenCodeMajor(runner("3.0.0"))).toBeNull();
  });
});

describe("version floor (latest 2.x only)", () => {
  it("pins the minimums", () => {
    expect(MIN_OPENCODE_V2).toBe("2.5.1");
    expect(MIN_CLAUDE_CODE).toBe("2.1.348");
  });
  it("compares numerically, ignoring prerelease/build suffixes", () => {
    expect(compareVersions("2.5.1", "2.5.1")).toBe(0);
    expect(compareVersions("2.10.0", "2.5.1")).toBe(1);
    expect(compareVersions("2.4.6", "2.5.1")).toBe(-1);
    expect(compareVersions("2.1.287", "2.1.348")).toBe(-1);
    expect(compareVersions("2.5.1-beta.1", "2.5.1")).toBe(0);
  });
  it("supports OpenCode 1.x (deprecated) and 2.x >= 2.5.1 only", () => {
    expect(isSupportedOpenCode("1.19.6")).toBe(true);
    expect(isSupportedOpenCode("2.5.1")).toBe(true);
    expect(isSupportedOpenCode("2.6.0")).toBe(true);
    expect(isSupportedOpenCode("2.4.6")).toBe(false);
    expect(isSupportedOpenCode("2.0.0")).toBe(false);
    expect(isSupportedOpenCode("3.0.0")).toBe(false);
    expect(isSupportedOpenCode(null)).toBe(false);
  });
  it("detects the Claude Code version via `claude --version`", () => {
    let argv: string[] = [];
    const r: VersionRunner = (cmd) => {
      argv = cmd;
      return {
        ok: true,
        stdout: "2.1.348 (Claude Code)",
        stderr: "",
        exitCode: 0,
      };
    };
    expect(detectClaudeCodeVersion(r)).toBe("2.1.348");
    expect(argv).toEqual(["claude", "--version"]);
    expect(detectClaudeCodeVersion(missing)).toBeNull();
  });
});
