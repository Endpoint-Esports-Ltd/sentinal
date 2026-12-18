import { describe, expect, it } from "bun:test";
import { createJsonLogger, redactFields } from "./log.js";

describe("redactFields", () => {
  it("should redact sensitive keys at any depth", () => {
    const out = redactFields({
      Authorization: "Bearer skt_abc",
      nested: { token: "x", api_secret: "y", Password: "z", cookie: "c" },
      list: [{ setCookie: "s" }],
      ok: "visible",
    });
    expect(out).toEqual({
      Authorization: "[REDACTED]",
      nested: {
        token: "[REDACTED]",
        api_secret: "[REDACTED]",
        Password: "[REDACTED]",
        cookie: "[REDACTED]",
      },
      list: [{ setCookie: "[REDACTED]" }],
      ok: "visible",
    });
  });

  it("should redact bearer tokens and URL userinfo inside strings", () => {
    const out = redactFields({
      error: "connect postgres://app:hunter2@db:5432/x failed",
      header: "got Bearer skt_live_0123456789abcdef in request",
    }) as Record<string, string>;
    expect(out.error).not.toContain("hunter2");
    expect(out.error).toContain("[REDACTED]@db");
    expect(out.header).not.toContain("skt_live_0123456789abcdef");
  });

  it("should survive cycles", () => {
    const a: Record<string, unknown> = { x: 1 };
    a.self = a;
    expect(redactFields(a)).toEqual({ x: 1, self: "[Circular]" });
  });
});

describe("createJsonLogger", () => {
  it("should write one redacted JSON line per call", () => {
    const lines: string[] = [];
    const log = createJsonLogger({
      write: (l) => lines.push(l),
      now: () => Date.UTC(2026, 11, 18),
    });
    log("warn", "auth failed for Bearer skt_x123456789012345", {
      token: "secret-value",
      status: 401,
    });
    expect(lines).toHaveLength(1);
    expect(lines[0]!.endsWith("\n")).toBe(true);
    const o = JSON.parse(lines[0]!);
    expect(o).toMatchObject({
      ts: "2026-12-18T00:00:00.000Z",
      level: "warn",
      token: "[REDACTED]",
      status: 401,
    });
    expect(o.msg).not.toContain("skt_x123456789012345");
    expect(lines[0]).not.toContain("secret-value");
  });

  it("should never let fields override ts, level or msg", () => {
    const lines: string[] = [];
    const log = createJsonLogger({ write: (l) => lines.push(l) });
    log("info", "hello", { level: "error", msg: "spoof", ts: "x" });
    const o = JSON.parse(lines[0]!);
    expect(o.level).toBe("info");
    expect(o.msg).toBe("hello");
    expect(o.ts).not.toBe("x");
  });
});
