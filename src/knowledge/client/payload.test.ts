import { describe, it, expect } from "bun:test";
import { newUuidV7, ObservationCreateSchema } from "../protocol/index.js";
import type { Observation } from "../../memory/types.js";
import {
  toCreatePayload,
  toPatchPayload,
  visibilityFor,
  type PayloadContext,
} from "./payload.js";

const ctx: PayloadContext = {
  repoRoots: ["/Users/x/repo"],
  home: "/Users/x",
  displayName: "github.com/org/repo",
};

function obs(over: Partial<Observation> = {}): Observation {
  return {
    id: 1,
    sessionId: "s1",
    projectPath: "/Users/x/repo",
    timestamp: 1000,
    type: "decision",
    title: "t",
    content: "c",
    filePaths: [],
    tags: [],
    metadata: {},
    qualityScore: 1,
    ...over,
  };
}

describe("toCreatePayload", () => {
  it("should normalize repo and home paths in title, content, files and metadata strings", () => {
    const p = toCreatePayload(
      obs({
        title: "edit /Users/x/repo/src/a.ts",
        content: "see /Users/x/other/b.md and /Users/x/repo/src/c.ts:10",
        filePaths: ["/Users/x/repo/src/a.ts", "/Users/x/notes.md"],
        metadata: { source: "manual", file: "/Users/x/repo/README.md", n: 3 },
      }),
      newUuidV7(),
      ctx,
    );
    expect(p.title).toBe("edit src/a.ts");
    expect(p.content).toBe("see ~/other/b.md and src/c.ts:10");
    expect(p.filePaths).toEqual(["src/a.ts", "~/notes.md"]);
    expect(p.metadata).toEqual({ source: "manual", file: "README.md", n: 3 });
    expect(p.displayName).toBe("github.com/org/repo");
    expect(JSON.stringify(p)).not.toContain("/Users/x");
  });

  it("should produce a payload valid against the protocol schema", () => {
    const p = toCreatePayload(obs(), newUuidV7(), ctx);
    expect(ObservationCreateSchema.safeParse(p).success).toBe(true);
  });

  it("should truncate oversized fields instead of failing", () => {
    const p = toCreatePayload(
      obs({
        title: "x".repeat(900),
        content: "y".repeat(150_000),
        tags: Array.from({ length: 300 }, (_, i) => `t${i}`),
        metadata: { big: "z".repeat(40_000), source: "auto-capture" },
      }),
      newUuidV7(),
      ctx,
    );
    expect(ObservationCreateSchema.safeParse(p).success).toBe(true);
    expect(p.title.length).toBeLessThanOrEqual(500);
    expect(p.content.length).toBeLessThanOrEqual(100_000);
    expect(p.tags).toHaveLength(200);
    expect(p.metadata.source).toBe("auto-capture");
  });

  it("should map citations lines to the wire tuple", () => {
    const p = toCreatePayload(
      obs({
        citations: [
          {
            path: "/Users/x/repo/src/a.ts",
            contentHash: "h",
            lines: { start: 3, end: 9 },
          },
        ],
      }),
      newUuidV7(),
      ctx,
    );
    expect(p.citations).toEqual([
      { path: "src/a.ts", contentHash: "h", lines: [3, 9] },
    ]);
  });

  it("should carry a namespace hint when known", () => {
    const p = toCreatePayload(obs(), newUuidV7(), { ...ctx, namespace: "hcd" });
    expect(p.namespace).toBe("hcd");
  });
});

describe("visibilityFor", () => {
  const auto = { source: "auto-capture" };
  it("should default auto-captured error/fix to private and everything else to team", () => {
    expect(visibilityFor({ type: "error", metadata: auto })).toBe("private");
    expect(
      visibilityFor({
        type: "fix",
        metadata: { source: "auto-capture-failure" },
      }),
    ).toBe("private");
    expect(visibilityFor({ type: "fix", metadata: {} })).toBe("team");
    expect(visibilityFor({ type: "decision", metadata: auto })).toBe("team");
  });

  it("should apply user, then server, then the row's own visibility", () => {
    const user = { autoCapture: "team" as const, default: "private" as const };
    expect(visibilityFor({ type: "error", metadata: auto }, user)).toBe("team");
    expect(visibilityFor({ type: "decision", metadata: {} }, user)).toBe(
      "private",
    );
    const server = { byType: { decision: "team" as const } };
    expect(
      visibilityFor({ type: "decision", metadata: {} }, user, server),
    ).toBe("team");
    expect(
      visibilityFor(
        { type: "decision", metadata: {}, visibility: "private" },
        user,
        server,
      ),
    ).toBe("private");
  });
});

describe("toPatchPayload", () => {
  it("should normalize paths and drop undefined fields", () => {
    expect(
      toPatchPayload(
        { title: "in /Users/x/repo/a.ts", filePaths: ["/Users/x/repo/a.ts"] },
        ctx,
      ),
    ).toEqual({ title: "in a.ts", filePaths: ["a.ts"] });
  });
});
