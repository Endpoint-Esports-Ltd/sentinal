import { describe, expect, it } from "bun:test";
import { rrf } from "../../../retrieval/index.js";
import { newUuidV7 } from "../../protocol/index.js";
import { createMemoryStorage } from "../storage/memory.js";
import type {
  Candidate,
  KnowledgeStorage,
  ProjectScope,
} from "../storage/types.js";
import { createServerMetrics } from "../metrics.js";
import { createEmbedQueue } from "../embed/queue.js";
import { createFakeEmbedder } from "../testing/fake-embedder.js";
import {
  ENTITY_BOOST,
  boostKeysFor,
  rankCandidates,
  searchProject,
  searchTerms,
} from "./pipeline.js";

const NOW = 1_800_000_000_000;

function cand(id: number, over: Partial<Candidate> = {}): Candidate {
  return {
    id,
    uid: `u${id}`,
    type: "decision",
    title: `t${id}`,
    author: "a",
    visibility: "team",
    timestamp: NOW - 1000,
    filePaths: [],
    qualityScore: 1,
    lastUsedAt: null,
    useCount: 0,
    invalidatedAt: null,
    supersededBy: null,
    shared: false,
    entityMatch: false,
    ...over,
  };
}

describe("searchTerms", () => {
  it("should combine stop-worded terms and identifier parts", () => {
    const t = searchTerms("why does readSidecarPort fail?");
    expect(t).toContain("readsidecarport");
    expect(t).toContain("sidecar");
    expect(t).toContain("port");
    expect(t).not.toContain("why");
    expect(t.every((x) => /^[a-z0-9]+$/.test(x))).toBe(true);
  });
});

describe("rankCandidates", () => {
  it("should keep rrf order when nothing else differs", () => {
    const vector = [cand(1), cand(2), cand(3)];
    const fts = [cand(3), cand(4)];
    const ranked = rankCandidates({ vector, fts }, { now: NOW, limit: 10 });
    const expected = rrf([vector.map((c) => c.id), fts.map((c) => c.id)]).map(
      (f) => f.id,
    );
    expect(ranked.map((r) => r.id)).toEqual(expected);
  });

  it("should boost entity matches", () => {
    const vector = [cand(1), cand(2, { entityMatch: true })];
    const ranked = rankCandidates({ vector, fts: [] }, { now: NOW, limit: 10 });
    expect(ranked.map((r) => r.id)).toEqual([2, 1]);
    expect(ENTITY_BOOST).toBe(1.25);
  });

  it("should rank an invalidated row below a valid equal-score row", () => {
    const vector = [cand(1, { invalidatedAt: NOW - 10 })];
    const fts = [cand(2)];
    const ranked = rankCandidates({ vector, fts }, { now: NOW, limit: 10 });
    expect(ranked.map((r) => r.id)).toEqual([2, 1]);
  });

  it("should skip freshness when asked (eval parity with hybrid-gte)", () => {
    const vector = [cand(1, { timestamp: NOW - 400 * 86_400_000 }), cand(2)];
    const fts = [cand(2), cand(1, { timestamp: NOW - 400 * 86_400_000 })];
    // rrf ties 1 and 2; with freshness the newer row wins.
    expect(
      rankCandidates({ vector, fts }, { now: NOW, limit: 10 }).map((r) => r.id),
    ).toEqual([2, 1]);
    const plain = rankCandidates(
      { vector, fts },
      { now: NOW, limit: 10, freshness: false },
    );
    const fused = rrf([vector.map((c) => c.id), fts.map((c) => c.id)]);
    expect(plain.map((r) => r.score)).toEqual(fused.map((f) => f.score));
  });

  it("should return trimmed index rows with a score", () => {
    const [r] = rankCandidates(
      { vector: [cand(1)], fts: [] },
      { now: NOW, limit: 1 },
    );
    expect(Object.keys(r!).sort()).toEqual(
      [
        "author",
        "filePaths",
        "id",
        "score",
        "timestamp",
        "title",
        "type",
        "uid",
        "visibility",
      ].sort(),
    );
  });
});

describe("searchProject", () => {
  const PID = "pid1_" + "a".repeat(64);
  async function seeded() {
    const storage = createMemoryStorage();
    const ps: ProjectScope = {
      tenantId: "t",
      subject: "alice",
      projectId: PID,
      namespace: "default",
    };
    await storage.ensureTenant(ps);
    await storage.assign(ps, PID, "default");
    const mk = (title: string, filePaths: string[] = []) =>
      storage.createObservation(ps, {
        uid: newUuidV7(),
        sessionId: "s",
        type: "decision",
        title,
        content: title,
        filePaths,
        tags: [],
        metadata: {},
        timestamp: Date.now(),
        visibility: "team",
      });
    await mk("sidecar socket retry falls back to http", [
      "src/sidecar/client.ts",
    ]);
    await mk("worktree slot pool keyed by project");
    return { storage, ps };
  }

  it("should count the storage's pruning outcome", async () => {
    const { ps } = await seeded();
    const metrics = createServerMetrics();
    for (const prune of ["hit", "fallback", undefined] as const) {
      const storage = {
        searchCandidates: async () => ({
          vector: [],
          fts: [],
          plan: "none" as const,
          prune,
        }),
      } as unknown as KnowledgeStorage;
      await searchProject({
        storage,
        embedder: null,
        ps,
        req: { query: "sidecar retry", limit: 5 },
        metrics,
      });
    }
    const text = metrics.registry.render();
    expect(text).toContain('sentinal_search_prune_total{result="hit"} 1');
    expect(text).toContain('sentinal_search_prune_total{result="fallback"} 1');
  });

  it("should be FTS-only and degraded without an embedder", async () => {
    const { storage, ps } = await seeded();
    const r = await searchProject({
      storage,
      embedder: null,
      ps,
      req: { query: "sidecar retry", limit: 5 },
    });
    expect(r.degraded).toBe("fts-only");
    expect(r.results[0]!.title).toContain("sidecar");
  });

  it("should use vectors once embedded, and boost files", async () => {
    const { storage, ps } = await seeded();
    const embedder = createFakeEmbedder();
    await createEmbedQueue({ storage, embedder }).drainOnce();
    const r = await searchProject({
      storage,
      embedder,
      ps,
      req: { query: "slot pool", limit: 5, files: ["src/sidecar/client.ts"] },
      entityMode: "boost",
    });
    expect(r.degraded).toBeUndefined();
    expect(r.results.length).toBe(2);
    // ×1.25 is not enough to outrank a vector+keyword match.
    expect(r.results[0]!.title).toContain("worktree");
    // List mode fuses the file match as a full third list (local parity).
    const listed = await searchProject({
      storage,
      embedder,
      ps,
      req: { query: "slot pool", limit: 5, files: ["src/sidecar/client.ts"] },
      entityMode: "list",
    });
    expect(listed.results[0]!.title).toContain("sidecar");
  });

  it("should build boost keys from files", () => {
    expect(boostKeysFor(["src/a/b.ts"])).toContain("file:src/a/b.ts");
    expect(boostKeysFor(undefined)).toEqual([]);
  });
});
