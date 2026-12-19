import { describe, it, expect } from "bun:test";
import { toRow, type RawRow } from "./outbox-row.js";

const raw = (over: Partial<RawRow> = {}): RawRow => ({
  id: 1,
  route: "team",
  project_id: "p",
  kind: "create",
  uid: "u",
  target_remote_id: null,
  payload: '{"title":"t"}',
  local_id: null,
  attempts: 0,
  next_attempt_at: 0,
  last_error: null,
  created_at: 5,
  ...over,
});

describe("toRow", () => {
  it("should map an unbound row and survive a corrupt payload", () => {
    const r = toRow(raw({ payload: "{" }));
    expect(r.payload).toEqual({});
    expect(r.binding).toBeNull();
    expect(r.createdAt).toBe(5);
  });

  it("should map the joined binding", () => {
    const r = toRow(
      raw({
        b_url: "http://k",
        b_scope: "s",
        b_project_key: "/repo",
        b_project_id: "p",
        b_namespace: null,
      }),
    );
    expect(r.binding).toEqual({
      url: "http://k",
      scope: "s",
      projectKey: "/repo",
      projectId: "p",
      namespace: null,
    });
  });
});
