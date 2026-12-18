import { describe, it, expect } from "bun:test";
import { KnowledgeHttpError } from "./http-transport.js";

describe("KnowledgeHttpError", () => {
  it("should redact bearer tokens from its message", () => {
    const e = new KnowledgeHttpError(
      "NETWORK",
      0,
      "failed with Authorization: Bearer abc.def.ghi",
    );
    expect(e.message).not.toContain("abc.def.ghi");
  });

  it("should classify transient failures", () => {
    expect(new KnowledgeHttpError("NETWORK", 0, "x").transient).toBe(true);
    expect(new KnowledgeHttpError("TIMEOUT", 0, "x").transient).toBe(true);
    expect(new KnowledgeHttpError("INTERNAL", 503, "x").transient).toBe(true);
    expect(new KnowledgeHttpError("RATE_LIMITED", 429, "x").transient).toBe(
      true,
    );
    expect(new KnowledgeHttpError("INVALID_REQUEST", 400, "x").transient).toBe(
      false,
    );
    expect(
      new KnowledgeHttpError("PROJECT_UNASSIGNED", 409, "x").transient,
    ).toBe(false);
  });
});
