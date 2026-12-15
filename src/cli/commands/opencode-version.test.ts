import { describe, it, expect } from "bun:test";
import {
  detectOpenCodeMajor,
  detectOpenCodeVersion,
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
