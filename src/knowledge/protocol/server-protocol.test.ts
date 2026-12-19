import { describe, expect, it } from "bun:test";
import { newUuidV7 } from "./ids.js";
import * as protocol from "./index.js";
import { ERROR_CODES } from "./meta.js";
import {
  AliasRequestSchema,
  MaintainRequestSchema,
  MoveRequestSchema,
  NamespaceRulesSchema,
  OriginGlobSchema,
  PurgeRequestSchema,
  RelatedSearchRequestSchema,
} from "./server-admin.js";
import { SERVER_ERROR_CODES } from "./server-errors.js";
import {
  MarkReadRequestSchema,
  NotificationCreateSchema,
  NotificationListQuerySchema,
} from "./server-notifications.js";
import {
  SpecEventsQuerySchema,
  SpecEventsRequestSchema,
  SpecSlugSchema,
  SpecSnapshotSchema,
} from "./server-specs.js";
import {
  LsnSchema,
  ShareRequestSchema,
  TimelineAuthorQuerySchema,
} from "./server-team.js";

const PID = "pid1_" + "a".repeat(64);
const PID2 = "pid1_" + "b".repeat(64);

describe("server-admin schemas", () => {
  it("should accept rules with ids, origins and a threshold", () => {
    const r = NamespaceRulesSchema.parse({
      projectIds: [PID],
      origins: ["github.com/endpoint-esports-ltd/*"],
      autoPromoteThreshold: 5,
    });
    expect(r.projectIds).toEqual([PID]);
    expect(NamespaceRulesSchema.parse({})).toEqual({
      projectIds: [],
      origins: [],
    });
  });

  it("should reject unknown keys and malformed origin globs", () => {
    expect(NamespaceRulesSchema.safeParse({ x: 1 }).success).toBe(false);
    for (const bad of [
      "https://github.com/x/*",
      "GitHub.com/x",
      "github.com",
      "github.com/x/**",
      "git@github.com:x/y",
      "",
    ]) {
      expect(OriginGlobSchema.safeParse(bad).success).toBe(false);
    }
    expect(OriginGlobSchema.safeParse("gitlab.example.com/a/b-*").success).toBe(
      true,
    );
  });

  it("should require distinct alias and canonical ids", () => {
    expect(
      AliasRequestSchema.safeParse({ aliasId: PID, canonicalId: PID }).success,
    ).toBe(false);
    expect(
      AliasRequestSchema.safeParse({ aliasId: PID, canonicalId: PID2 }).success,
    ).toBe(true);
    expect(
      AliasRequestSchema.safeParse({ aliasId: "x", canonicalId: PID2 }).success,
    ).toBe(false);
  });

  it("should validate move, purge and maintain bodies", () => {
    expect(MoveRequestSchema.safeParse({ namespace: "hcd" }).success).toBe(
      true,
    );
    expect(MoveRequestSchema.safeParse({ namespace: "HCD" }).success).toBe(
      false,
    );
    expect(PurgeRequestSchema.parse({})).toEqual({});
    expect(
      PurgeRequestSchema.safeParse({ ids: Array(1001).fill(1) }).success,
    ).toBe(false);
    expect(MaintainRequestSchema.parse({ action: "prune" })).toEqual({
      action: "prune",
    });
    expect(
      MaintainRequestSchema.safeParse({ action: "prune", threshold: 2 })
        .success,
    ).toBe(false);
  });

  it("should cap related-search targets at 20", () => {
    const t = { namespace: "default", projectId: PID };
    expect(
      RelatedSearchRequestSchema.parse({ targets: [t], query: "q" }).limit,
    ).toBe(10);
    expect(
      RelatedSearchRequestSchema.safeParse({
        targets: Array(21).fill(t),
        query: "q",
      }).success,
    ).toBe(false);
  });
});

describe("server-specs schemas", () => {
  it("should accept plan slugs and reject path-like ones", () => {
    expect(
      SpecSlugSchema.safeParse("2026-12-18-distributed-knowledge-server")
        .success,
    ).toBe(true);
    for (const bad of ["../x", "a/b", "", ".hidden"]) {
      expect(SpecSlugSchema.safeParse(bad).success).toBe(false);
    }
  });

  it("should parse a snapshot with tasks", () => {
    const s = SpecSnapshotSchema.parse({
      title: "Plan",
      status: "IN_PROGRESS",
      tasks: [{ position: 1, title: "T", status: "pending" }],
    });
    expect(s.tasks[0]!.startedAt).toBeUndefined();
    expect(SpecSnapshotSchema.safeParse({ title: "x" }).success).toBe(false);
  });

  it("should require UUIDv7 event uids and cap batches", () => {
    const ev = { uid: newUuidV7(), type: "task_started", at: 1 };
    expect(SpecEventsRequestSchema.parse({ events: [ev] }).events).toHaveLength(
      1,
    );
    expect(
      SpecEventsRequestSchema.safeParse({ events: [{ ...ev, uid: "x" }] })
        .success,
    ).toBe(false);
    expect(
      SpecEventsRequestSchema.safeParse({ events: Array(101).fill(ev) })
        .success,
    ).toBe(false);
    expect(SpecEventsQuerySchema.parse({}).limit).toBe(100);
  });
});

describe("server-notifications schemas", () => {
  it("should validate create, list and mark-read", () => {
    const n = NotificationCreateSchema.parse({
      uid: newUuidV7(),
      type: "warning",
      title: "Outbox not empty",
    });
    expect(n.type).toBe("warning");
    expect(
      NotificationCreateSchema.safeParse({ ...n, type: "panic" }).success,
    ).toBe(false);
    expect(NotificationListQuerySchema.parse({})).toEqual({
      unread: true,
      limit: 50,
    });
    expect(NotificationListQuerySchema.parse({ unread: "false" }).unread).toBe(
      false,
    );
    expect(MarkReadRequestSchema.safeParse({ ids: [] }).success).toBe(false);
  });
});

describe("server-team schemas", () => {
  it("should validate share, author filter and LSNs", () => {
    expect(ShareRequestSchema.parse({ shared: true }).shared).toBe(true);
    expect(ShareRequestSchema.safeParse({}).success).toBe(false);
    expect(TimelineAuthorQuerySchema.parse({ author: "alice" }).author).toBe(
      "alice",
    );
    expect(LsnSchema.safeParse("0/16B3740").success).toBe(true);
    expect(LsnSchema.safeParse("16B3740").success).toBe(false);
  });
});

describe("server-errors", () => {
  it("should extend the protocol error codes", () => {
    for (const c of ERROR_CODES) expect(SERVER_ERROR_CODES).toContain(c);
    expect(SERVER_ERROR_CODES).toContain("NAMESPACE_NOT_EMPTY");
    expect(SERVER_ERROR_CODES).toContain("ALIAS_CONFLICT");
    expect(SERVER_ERROR_CODES).toContain("NOT_CAUGHT_UP");
    expect(SERVER_ERROR_CODES).toContain("WRITE_TIMEOUT");
  });
});

describe("usage + namespace listing schemas", () => {
  it("should accept 1–100 positive ids and nothing else", () => {
    const { UsageRequestSchema } = protocol;
    expect(UsageRequestSchema.safeParse({ ids: [1, 2] }).success).toBe(true);
    expect(UsageRequestSchema.safeParse({ ids: [] }).success).toBe(false);
    expect(
      UsageRequestSchema.safeParse({
        ids: Array.from({ length: 101 }, (_, i) => i + 1),
      }).success,
    ).toBe(false);
    expect(UsageRequestSchema.safeParse({ ids: [0] }).success).toBe(false);
    expect(UsageRequestSchema.safeParse({ ids: [1], x: 1 }).success).toBe(
      false,
    );
    expect(protocol.UsageResponseSchema.parse({ marked: 0 })).toEqual({
      marked: 0,
    });
  });

  it("should default access to read and validate the project id", () => {
    const { NamespacesQuerySchema } = protocol;
    expect(NamespacesQuerySchema.parse({})).toEqual({ access: "read" });
    expect(NamespacesQuerySchema.parse({ access: "write" }).access).toBe(
      "write",
    );
    expect(NamespacesQuerySchema.safeParse({ access: "own" }).success).toBe(
      false,
    );
    expect(
      NamespacesQuerySchema.safeParse({ project: "not-a-pid" }).success,
    ).toBe(false);
    const pid = "pid1_" + "a".repeat(64);
    expect(NamespacesQuerySchema.parse({ project: pid }).project).toBe(pid);
    expect(
      protocol.NamespacesResponseSchema.safeParse({ namespaces: ["Bad NS"] })
        .success,
    ).toBe(false);
  });
});
