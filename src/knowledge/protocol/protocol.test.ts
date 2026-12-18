import { describe, expect, it } from "bun:test";
import {
  AssignmentRequestSchema,
  BatchSearchRequestSchema,
  ERROR_CODES,
  LocateRequestSchema,
  LocateResponseSchema,
  MetaResponseSchema,
  NamespaceSchema,
  ObservationCreateSchema,
  ObservationPatchSchema,
  ObservationSchema,
  ProjectIdSchema,
  SearchRequestSchema,
  SessionContextRequestSchema,
  TimelineQuerySchema,
  UidSchema,
  isUuidV7,
  newUuidV7,
} from "./index.js";

const PID = "pid1_" + "a".repeat(64);
const UID = "0193f1c2-7b3a-7c4d-8e5f-0123456789ab";

function validCreate(over: Record<string, unknown> = {}) {
  return {
    uid: UID,
    sessionId: "s1",
    type: "decision",
    title: "Use Bun.SQL",
    content: "Because it is built in.",
    filePaths: ["src/a.ts"],
    tags: ["db"],
    metadata: { source: "manual" },
    timestamp: 1_766_000_000_000,
    visibility: "team",
    ...over,
  };
}

describe("ids", () => {
  it("should accept portable project ids and reject others", () => {
    expect(ProjectIdSchema.safeParse(PID).success).toBe(true);
    expect(ProjectIdSchema.safeParse("pid1r_" + "0".repeat(64)).success).toBe(
      true,
    );
    expect(ProjectIdSchema.safeParse("pidl_" + "f".repeat(64)).success).toBe(
      true,
    );
    expect(ProjectIdSchema.safeParse("pid1_" + "A".repeat(64)).success).toBe(
      false,
    );
    expect(ProjectIdSchema.safeParse("/Users/x/repo").success).toBe(false);
  });

  it("should accept namespace names per the master regex", () => {
    expect(NamespaceSchema.safeParse("default").success).toBe(true);
    expect(NamespaceSchema.safeParse("hcd-2").success).toBe(true);
    expect(NamespaceSchema.safeParse("-bad").success).toBe(false);
    expect(NamespaceSchema.safeParse("Upper").success).toBe(false);
  });

  it("should accept only UUIDv7 uids", () => {
    expect(UidSchema.safeParse(UID).success).toBe(true);
    // v4
    expect(
      UidSchema.safeParse("0193f1c2-7b3a-4c4d-8e5f-0123456789ab").success,
    ).toBe(false);
    expect(isUuidV7("nope")).toBe(false);
  });

  it("should generate valid UUIDv7 values", () => {
    const a = newUuidV7();
    expect(isUuidV7(a)).toBe(true);
    expect(newUuidV7()).not.toBe(a);
  });
});

describe("observations", () => {
  it("should accept a valid create body", () => {
    expect(ObservationCreateSchema.safeParse(validCreate()).success).toBe(true);
  });

  it("should reject a client-sent author", () => {
    const r = ObservationCreateSchema.safeParse(validCreate({ author: "me" }));
    expect(r.success).toBe(false);
  });

  it("should require visibility", () => {
    const body = validCreate();
    delete (body as Record<string, unknown>).visibility;
    expect(ObservationCreateSchema.safeParse(body).success).toBe(false);
    expect(
      ObservationCreateSchema.safeParse(validCreate({ visibility: "public" }))
        .success,
    ).toBe(false);
  });

  it("should reject unknown types and oversized metadata", () => {
    expect(
      ObservationCreateSchema.safeParse(validCreate({ type: "gossip" }))
        .success,
    ).toBe(false);
    expect(
      ObservationCreateSchema.safeParse(
        validCreate({ metadata: { big: "x".repeat(17_000) } }),
      ).success,
    ).toBe(false);
  });

  it("should accept an optional namespace hint and citations", () => {
    const r = ObservationCreateSchema.safeParse(
      validCreate({
        namespace: "endpoint",
        displayName: "github.com/org/repo",
        citations: [{ path: "src/a.ts", lines: [1, 3], contentHash: "abc" }],
      }),
    );
    expect(r.success).toBe(true);
  });

  it("should require at least one field in a patch and reject author", () => {
    expect(ObservationPatchSchema.safeParse({}).success).toBe(false);
    expect(ObservationPatchSchema.safeParse({ title: "x" }).success).toBe(true);
    expect(
      ObservationPatchSchema.safeParse({ invalidatedAt: null }).success,
    ).toBe(true);
    expect(ObservationPatchSchema.safeParse({ author: "x" }).success).toBe(
      false,
    );
  });

  it("should describe a full observation", () => {
    const r = ObservationSchema.safeParse({
      id: 1,
      uid: UID,
      projectId: PID,
      sessionId: "s1",
      type: "fix",
      title: "t",
      content: "c",
      filePaths: [],
      tags: [],
      metadata: {},
      timestamp: 1,
      author: "token:ci",
      visibility: "private",
      shared: false,
      qualityScore: 1,
      citations: [],
      validFrom: null,
      invalidatedAt: null,
      supersededBy: null,
      lastUsedAt: null,
      useCount: 0,
      occurrences: 1,
    });
    expect(r.success).toBe(true);
  });

  it("should default timeline window sizes", () => {
    const r = TimelineQuerySchema.parse({});
    expect(r.before).toBeGreaterThan(0);
    expect(r.after).toBeGreaterThanOrEqual(0);
  });
});

describe("search", () => {
  it("should default limit and cap it at 50", () => {
    expect(SearchRequestSchema.parse({ query: "x" }).limit).toBe(10);
    expect(
      SearchRequestSchema.safeParse({ query: "x", limit: 51 }).success,
    ).toBe(false);
    expect(SearchRequestSchema.safeParse({ query: "" }).success).toBe(false);
  });

  it("should accept up to 8 batch queries and reject 9", () => {
    const q = { projectId: PID, query: "x" };
    expect(
      BatchSearchRequestSchema.safeParse({ queries: Array(8).fill(q) }).success,
    ).toBe(true);
    expect(
      BatchSearchRequestSchema.safeParse({ queries: Array(9).fill(q) }).success,
    ).toBe(false);
  });

  it("should default and cap the session-context budget", () => {
    expect(SessionContextRequestSchema.parse({}).budgetTokens).toBe(1500);
    expect(
      SessionContextRequestSchema.safeParse({ budgetTokens: 9000 }).success,
    ).toBe(false);
  });
});

describe("meta, locate, assignment", () => {
  it("should cap locate at 100 ids", () => {
    expect(
      LocateRequestSchema.safeParse({ projectIds: Array(100).fill(PID) })
        .success,
    ).toBe(true);
    expect(
      LocateRequestSchema.safeParse({ projectIds: Array(101).fill(PID) })
        .success,
    ).toBe(false);
    expect(LocateRequestSchema.safeParse({ projectIds: [] }).success).toBe(
      false,
    );
  });

  it("should describe locate results as namespace or unknown", () => {
    expect(
      LocateResponseSchema.safeParse({
        results: { [PID]: { namespace: "default" }, other: { unknown: true } },
      }).success,
    ).toBe(true);
  });

  it("should validate an assignment", () => {
    expect(
      AssignmentRequestSchema.safeParse({ namespace: "default" }).success,
    ).toBe(true);
    expect(AssignmentRequestSchema.safeParse({ namespace: "X" }).success).toBe(
      false,
    );
  });

  it("should describe meta", () => {
    const r = MetaResponseSchema.safeParse({
      serverVersion: "1.0.0",
      protocol: 1,
      embeddingModel: {
        id: "Xenova/gte-small",
        dim: 384,
        dtype: "q8",
        modelKey: "Xenova/gte-small|q8|384",
      },
      capabilities: ["search"],
    });
    expect(r.success).toBe(true);
  });

  it("should list the stable error codes", () => {
    expect(ERROR_CODES).toContain("PROJECT_NOT_FOUND");
    expect(ERROR_CODES).toContain("PROJECT_UNASSIGNED");
    expect(ERROR_CODES).toContain("UID_CONFLICT");
  });
});
