import { describe, expect, it } from "bun:test";
import { prepareObservation } from "./write-prep.js";
import type { CreateInput } from "./types.js";

const base: CreateInput = {
  uid: "0193f1c2-7b3a-7c4d-8e5f-0123456789ab",
  sessionId: "s1",
  type: "error",
  title: "TypeError in parseConfig",
  content: "src/config/loadConfig.ts threw at readSidecarPort()",
  filePaths: ["src/config/loadConfig.ts"],
  tags: ["config"],
  metadata: { source: "auto-capture" },
  timestamp: 1_000,
  visibility: "private",
};

describe("prepareObservation", () => {
  it("should redact secrets before signing", () => {
    const secret = "ghp_" + "a".repeat(40);
    const p = prepareObservation({ ...base, content: `key ${secret}` });
    expect(p.content).not.toContain(secret);
    const q = prepareObservation({
      ...base,
      content: `key ${"ghp_" + "b".repeat(40)}`,
    });
    // Same redacted text → same signature.
    expect(p.dedupeSignature).toBe(q.dedupeSignature);
  });

  it("should sign auto-captures and not manual observations", () => {
    expect(prepareObservation(base).dedupeSignature).toMatch(/^[0-9a-f]{40}$/);
    expect(
      prepareObservation({
        ...base,
        type: "decision",
        metadata: { source: "manual" },
      }).dedupeSignature,
    ).toBeNull();
  });

  it("should honour a client error signature like the sidecar", () => {
    const p = prepareObservation({
      ...base,
      metadata: { source: "auto-capture", signature: "client-sig" },
    });
    expect(p.dedupeSignature).toBe("client-sig");
  });

  it("should build identifier text, entities and the composed embed text", () => {
    const p = prepareObservation(base);
    expect(p.identText.split(" ")).toContain("parseconfig");
    expect(p.identText.split(" ")).toContain("parse");
    expect(p.entityKeys).toContain("file:src/config/loadConfig.ts");
    expect(p.embedText.startsWith("error | TypeError in parseConfig |")).toBe(
      true,
    );
  });

  it("should flag auto-captured fix rows for title dedupe", () => {
    expect(prepareObservation({ ...base, type: "fix" }).titleDedupe).toBe(true);
    expect(prepareObservation(base).titleDedupe).toBe(false);
  });
});
