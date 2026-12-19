import { describe, it, expect } from "bun:test";
import { deadLetterNotices } from "./client-guard.js";
import type { OutboxRow } from "./outbox.js";

const row = (id: number, projectKey: string | null, payload = {}) =>
  ({
    id,
    route: "team",
    projectId: "pid1_x",
    kind: "create",
    uid: `u${id}`,
    targetRemoteId: null,
    payload,
    localId: null,
    attempts: 0,
    nextAttemptAt: 0,
    lastError: null,
    createdAt: 0,
    binding: projectKey
      ? {
          url: "u",
          scope: "s",
          projectKey,
          projectId: "pid1_x",
          namespace: null,
        }
      : null,
  }) as OutboxRow;

describe("deadLetterNotices", () => {
  it("should raise one notice per project with counts and reasons, never content", () => {
    const notes = deadLetterNotices(
      [
        { row: row(1, "/a", { title: "SECRET TITLE" }), reason: "url-changed" },
        { row: row(2, "/a"), reason: "principal-changed" },
        { row: row(3, null), reason: "unbound" },
      ],
      () => ["/b"],
    );
    expect(notes).toHaveLength(2);
    const a = notes.find((n) => n.projectPath === "/a")!;
    expect(a.source).toBe("knowledge-dead-letter");
    expect(a.message).toContain("2 queued writes");
    expect(a.message).toContain("url-changed");
    expect(a.message).toContain("principal-changed");
    expect(a.message).toContain("sentinal knowledge dead-letters");
    expect(a.message).not.toContain("SECRET");
    expect(notes.find((n) => n.projectPath === "/b")!.message).toContain(
      "unbound",
    );
  });

  it("should skip rows with no known project key", () => {
    expect(
      deadLetterNotices([{ row: row(1, null), reason: "unbound" }], () => []),
    ).toEqual([]);
  });
});
