import { describe, expect, it } from "bun:test";
import { errorText, redactErrorText } from "./redact.js";

describe("redactErrorText", () => {
  it("should mask URL credentials", () => {
    const out = redactErrorText(
      "connect postgres://app:supersecret@db.internal:5432/k failed; retry postgresql://owner@x/y",
    );
    expect(out).not.toContain("supersecret");
    expect(out).not.toContain("owner@");
    expect(out).toContain("postgres://[REDACTED]@db.internal:5432/k");
    expect(out).toContain("postgresql://[REDACTED]@x/y");
  });

  it("should keep redactSecrets' bearer and token masking", () => {
    const out = redactErrorText("Bearer abc.def skt_live_123");
    expect(out).toBe("Bearer [REDACTED] skt_[REDACTED]");
  });

  it("should leave URLs without credentials alone", () => {
    expect(redactErrorText("GET http://127.0.0.1:7433/readyz")).toBe(
      "GET http://127.0.0.1:7433/readyz",
    );
  });
});

describe("errorText", () => {
  it("should redact Error messages and plain values", () => {
    expect(errorText(new Error("postgres://a:b@h/d down"))).toBe(
      "postgres://[REDACTED]@h/d down",
    );
    expect(errorText("x")).toBe("x");
  });
});
