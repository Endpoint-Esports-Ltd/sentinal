/**
 * Store write path for retrieval (Phase 10 Task 8): idents, entities,
 * valid_from on insert/update; supersession, invalidation, usage and
 * citations; the new fields on deserialized observations.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { MemoryStore } from "./store.js";
import { MemoryService } from "./service.js";
import type { CreateObservation } from "./types.js";

let store: MemoryStore;

beforeEach(() => {
  store = new MemoryStore(":memory:");
});
afterEach(() => store.close());

const T0 = 1_700_000_000_000;
const make = (o: Partial<CreateObservation> = {}): CreateObservation => ({
  sessionId: "s",
  projectPath: "/p/a",
  timestamp: T0,
  type: "decision",
  title: "Ledger sync uses cursors",
  content: "reconcileLedgerBatch walks a cursor table",
  filePaths: ["svc/ledger/sync.ts"],
  tags: ["billing"],
  metadata: {},
  ...o,
});

const raw = (id: number) =>
  store
    .getRawDb()
    .prepare(
      "SELECT idents, valid_from, use_count, last_used_at, superseded_by, invalidated_at, citations FROM observations WHERE id = ?",
    )
    .get(id) as {
    idents: string;
    valid_from: number;
    use_count: number;
    last_used_at: number | null;
    superseded_by: number | null;
    invalidated_at: number | null;
    citations: string;
  };

const entities = (id: number) =>
  (
    store
      .getRawDb()
      .prepare(
        "SELECT kind || ':' || value AS e FROM observation_entities WHERE observation_id = ? ORDER BY e",
      )
      .all(id) as { e: string }[]
  ).map((r) => r.e);

const v2 = (q: string) =>
  (
    store
      .getRawDb()
      .prepare(
        "SELECT rowid FROM observations_fts_v2 WHERE observations_fts_v2 MATCH ?",
      )
      .all(q) as { rowid: number }[]
  ).map((r) => r.rowid);

describe("insert / update enrichment", () => {
  it("insert fills idents, valid_from and entities; v2 FTS finds the camelCase part", () => {
    const o = store.insertObservation(make());
    const r = raw(o.id);
    expect(r.valid_from).toBe(T0);
    expect(r.idents.split(" ")).toContain("ledger");
    expect(entities(o.id)).toContain("file:svc/ledger/sync.ts");
    expect(entities(o.id)).toContain("symbol:reconcileLedgerBatch");
    expect(v2("batch")).toEqual([o.id]);
  });

  it("update recomputes idents and entities", () => {
    const o = store.insertObservation(make());
    store.updateObservation(o.id, {
      content: "now uses fetchInvoicePage",
      filePaths: ["svc/invoice/page.ts"],
    });
    expect(raw(o.id).idents.split(" ")).toContain("invoice");
    expect(raw(o.id).idents.split(" ")).not.toContain("reconcileledgerbatch");
    expect(entities(o.id)).toContain("symbol:fetchInvoicePage");
    expect(entities(o.id)).not.toContain("symbol:reconcileLedgerBatch");
    expect(v2("batch")).toEqual([]);
    expect(v2("page")).toEqual([o.id]);
  });

  it("deserialized observations expose the new fields", () => {
    const o = store.insertObservation(make());
    expect(o.validFrom).toBe(T0);
    expect(o.useCount).toBe(0);
    expect(o.citations).toEqual([]);
    expect(o.supersededBy ?? null).toBeNull();
    expect(o.invalidatedAt ?? null).toBeNull();
    expect(o.lastUsedAt ?? null).toBeNull();
  });
});

describe("supersession", () => {
  it("same type + shared file + similar title supersedes the older row", () => {
    const old = store.insertObservation(make());
    const newer = store.insertObservation(make({ timestamp: T0 + 1000 }));
    expect(store.supersedeOlder(newer)).toEqual([old.id]);
    expect(store.getObservation(old.id)!.supersededBy).toBe(newer.id);
    // the newer row is untouched
    expect(store.getObservation(newer.id)!.supersededBy ?? null).toBeNull();
  });

  it("a different type, project, or no shared file never supersedes", () => {
    const old = store.insertObservation(make());
    const otherType = store.insertObservation(
      make({ type: "pattern", timestamp: T0 + 1 }),
    );
    const otherProject = store.insertObservation(
      make({ projectPath: "/p/b", timestamp: T0 + 2 }),
    );
    const noFile = store.insertObservation(
      make({ filePaths: ["svc/other.ts"], timestamp: T0 + 3 }),
    );
    for (const n of [otherType, otherProject, noFile]) {
      expect(store.supersedeOlder(n)).toEqual([]);
    }
    expect(store.getObservation(old.id)!.supersededBy ?? null).toBeNull();
  });

  it("an already superseded row is not a candidate again", () => {
    const old = store.insertObservation(make());
    const mid = store.insertObservation(make({ timestamp: T0 + 1 }));
    store.supersedeOlder(mid);
    const last = store.insertObservation(make({ timestamp: T0 + 2 }));
    expect(store.supersedeOlder(last)).toEqual([mid.id]);
    expect(store.getObservation(old.id)!.supersededBy).toBe(mid.id);
  });
});

describe("usage, invalidation, citations, entity matches", () => {
  it("recordUse bumps use_count and last_used_at without touching timestamp", () => {
    const o = store.insertObservation(make());
    store.recordUse([o.id, o.id, 999], T0 + 5);
    const r = raw(o.id);
    expect(r.use_count).toBe(2);
    expect(r.last_used_at).toBe(T0 + 5);
    expect(store.getObservation(o.id)!.timestamp).toBe(T0);
  });

  it("invalidate sets invalidated_at", () => {
    const o = store.insertObservation(make());
    expect(store.invalidate(o.id, T0 + 9)).toBe(true);
    expect(store.getObservation(o.id)!.invalidatedAt).toBe(T0 + 9);
    expect(store.invalidate(12345, T0)).toBe(false);
  });

  it("setCitations stores JSON citations", () => {
    const o = store.insertObservation(make());
    store.setCitations(o.id, [{ path: "a.ts", contentHash: "h" }]);
    expect(store.getObservation(o.id)!.citations).toEqual([
      { path: "a.ts", contentHash: "h" },
    ]);
  });

  it("entityMatches finds rows by file or symbol, newest first, project-scoped", () => {
    const a = store.insertObservation(make());
    const b = store.insertObservation(
      make({ projectPath: "/p/b", timestamp: T0 + 1 }),
    );
    const c = store.insertObservation(
      make({
        title: "Unrelated",
        content: "nothing",
        filePaths: [],
        timestamp: T0 + 2,
      }),
    );
    expect(store.entityMatches(["svc/ledger/sync.ts"], { limit: 10 })).toEqual([
      b.id,
      a.id,
    ]);
    expect(
      store.entityMatches(["reconcileLedgerBatch"], {
        project: "/p/a",
        limit: 10,
      }),
    ).toEqual([a.id]);
    expect(store.entityMatches([], { limit: 10 })).toEqual([]);
    void c;
  });
});

describe("MemoryService.addObservation applies supersession", () => {
  it("a near-duplicate newer observation supersedes the older one", () => {
    const service = new MemoryService(store);
    const old = service.addObservation(make());
    const newer = service.addObservation(make({ timestamp: T0 + 10 }));
    expect(service.getObservation(old.id)!.supersededBy).toBe(newer.id);
  });
});
