import { describe, expect, it } from "bun:test";
import { contextQuery as evalContextQuery } from "../../../tests/eval/adapters/session.js";
import { contextQuery, sessionEtag } from "./session-context.js";

const FIXTURES = [
  { branch: "feat/sidecar_retry-loop", changedFiles: ["src/a.ts", "b/c.ts"] },
  {
    branch: "main",
    plan: "docs/plans/x.md",
    task: "Task 3: storage",
    lastPrompt: "why does readSidecarPort fail",
    changedFiles: [],
  },
  { branch: "", changedFiles: [] },
  { branch: "fix//double--sep__x", task: "t", changedFiles: ["./x.ts"] },
];

describe("contextQuery parity", () => {
  it("should match the eval adapter's derivation exactly", () => {
    for (const f of FIXTURES) {
      expect(contextQuery(f)).toBe(evalContextQuery(f));
    }
  });
});

describe("sessionEtag", () => {
  const base = {
    generation: 4,
    subject: "alice",
    inputs: { branch: "main", changedFiles: [], budgetTokens: 1500 },
    cfg: { exactMax: 30_000, model: "m" },
    degraded: false,
    pendingEmbeddings: 0,
    now: Date.UTC(2026, 11, 18, 23, 59),
  };

  it("should be weak, carry the generation and the UTC day", () => {
    expect(sessionEtag(base)).toMatch(/^W\/"gen-4-[0-9a-f]{16}-20261218"$/);
  });

  it("should change with every hashed input", () => {
    const e = sessionEtag(base);
    expect(sessionEtag({ ...base, subject: "bob" })).not.toBe(e);
    expect(sessionEtag({ ...base, degraded: true })).not.toBe(e);
    expect(sessionEtag({ ...base, pendingEmbeddings: 1 })).not.toBe(e);
    expect(
      sessionEtag({ ...base, inputs: { ...base.inputs, branch: "x" } }),
    ).not.toBe(e);
    expect(sessionEtag({ ...base, now: base.now + 60_000 })).not.toBe(e);
    expect(sessionEtag({ ...base })).toBe(e);
  });
});
