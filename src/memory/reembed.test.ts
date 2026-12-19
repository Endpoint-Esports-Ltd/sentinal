/**
 * Re-embed (Phase 10 Task 6): fills v2 vectors for every observation that
 * has none for the current model — newest first, resumable (the meta table
 * is the cursor), single-flight in-process and lease-guarded across
 * processes. Uses a stub vector store that writes meta rows like the real one.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { MemoryStore } from "./store.js";
import type { CreateObservation, Observation } from "./types.js";
import type { VectorStore } from "./vector-store.js";
import {
  REEMBED_LEASE_KEY,
  readReembedLease,
  reembedVectors,
} from "./reembed.js";

const MODEL = "fake|q8|384";
let store: MemoryStore;

beforeEach(() => {
  store = new MemoryStore(":memory:");
});
afterEach(() => store.close());

const make = (i: number): CreateObservation => ({
  sessionId: "s",
  projectPath: "/p",
  timestamp: 1_700_000_000_000 + i,
  type: "decision",
  title: `obs ${i}`,
  content: "c",
  filePaths: [],
  tags: [],
  metadata: {},
});

function stubVectors(
  opts: {
    fail?: (id: number) => boolean;
    onIndex?: (o: Observation) => void | Promise<void>;
  } = {},
) {
  const calls: number[] = [];
  const vs = {
    isAvailable: () => true,
    modelKey: MODEL,
    async indexObservation(o: Observation) {
      calls.push(o.id);
      await opts.onIndex?.(o);
      if (opts.fail?.(o.id)) throw new Error("boom");
      store
        .getRawDb()
        .prepare(
          "INSERT OR REPLACE INTO observation_vector_meta VALUES (?, ?, 1, ?)",
        )
        .run(o.id, MODEL, Date.now());
      return 1;
    },
  };
  return { vs: vs as unknown as VectorStore, calls };
}

describe("reembedVectors", () => {
  it("embeds every missing observation newest first; a second run is a no-op", async () => {
    const ids = [1, 2, 3].map((i) => store.insertObservation(make(i)).id);
    const { vs, calls } = stubVectors();
    const r = await reembedVectors(store, vs, { delayMs: 0 });
    expect(r).toMatchObject({ scanned: 3, indexed: 3, failed: 0 });
    expect(calls).toEqual([...ids].reverse());
    const again = await reembedVectors(store, vs, { delayMs: 0 });
    expect(again).toMatchObject({ scanned: 0, indexed: 0 });
  });

  it("resumes after an abort without re-embedding done rows", async () => {
    for (let i = 0; i < 6; i++) store.insertObservation(make(i));
    const ac = new AbortController();
    const first = stubVectors({
      onIndex: () => {
        if (first.calls.length === 2) ac.abort();
      },
    });
    const r1 = await reembedVectors(store, first.vs, {
      delayMs: 0,
      signal: ac.signal,
    });
    expect(r1.aborted).toBe(true);
    expect(r1.indexed).toBe(2);
    const second = stubVectors();
    const r2 = await reembedVectors(store, second.vs, { delayMs: 0, batch: 2 });
    expect(r2.indexed).toBe(4);
    expect(new Set([...first.calls, ...second.calls]).size).toBe(6);
    expect(second.calls.some((id) => first.calls.includes(id))).toBe(false);
  });

  it("counts per-row failures without aborting", async () => {
    const ids = [1, 2, 3].map((i) => store.insertObservation(make(i)).id);
    const { vs } = stubVectors({ fail: (id) => id === ids[1] });
    const r = await reembedVectors(store, vs, { delayMs: 0 });
    expect(r).toMatchObject({ indexed: 2, failed: 1 });
  });

  it("logs progress every 100 rows and a summary", async () => {
    for (let i = 0; i < 150; i++) store.insertObservation(make(i));
    const logs: string[] = [];
    await reembedVectors(store, stubVectors().vs, {
      delayMs: 0,
      log: (m) => logs.push(m),
    });
    expect(logs.some((l) => l.includes("100/150"))).toBe(true);
    expect(logs[logs.length - 1]).toContain("150");
  });

  it("single-flight: a concurrent call in the same process is skipped", async () => {
    for (let i = 0; i < 3; i++) store.insertObservation(make(i));
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const slow = stubVectors({ onIndex: () => gate });
    const first = reembedVectors(store, slow.vs, { delayMs: 0 });
    const second = await reembedVectors(store, stubVectors().vs, {
      delayMs: 0,
    });
    expect(second.skipped).toBe("running");
    release();
    expect((await first).indexed).toBe(3);
  });

  it("a live lease held by another process makes it skip; expired or dead leases are taken", async () => {
    store.insertObservation(make(1));
    const now = Date.now();
    // our parent process: alive, and not us
    store.setSetting(
      REEMBED_LEASE_KEY,
      JSON.stringify({ pid: process.ppid, expiresAt: now + 60_000 }),
    );
    const held = await reembedVectors(store, stubVectors().vs, { delayMs: 0 });
    expect(held.skipped).toBe("lease");
    expect(held.holder).toBe(process.ppid);

    store.setSetting(
      REEMBED_LEASE_KEY,
      JSON.stringify({ pid: process.ppid, expiresAt: now - 1 }),
    );
    expect(
      (await reembedVectors(store, stubVectors().vs, { delayMs: 0 })).indexed,
    ).toBe(1);
    // released at the end
    expect(readReembedLease(store)).toBeNull();
  });

  it("terminates when indexing succeeds without recording vectors (no-progress guard)", async () => {
    for (let i = 0; i < 5; i++) store.insertObservation(make(i));
    const calls: number[] = [];
    const vs = {
      isAvailable: () => true,
      modelKey: MODEL,
      indexObservation: async (o: Observation) => {
        calls.push(o.id);
        return 1; // no meta row written
      },
    } as unknown as VectorStore;
    const r = await reembedVectors(store, vs, { delayMs: 0, batch: 2 });
    expect(calls.length).toBe(5);
    expect(new Set(calls).size).toBe(5);
    expect(r.indexed).toBe(5);
  }, 5000);

  it("renews the lease by elapsed time, not only per batch", async () => {
    for (let i = 0; i < 3; i++) store.insertObservation(make(i));
    const expiries: number[] = [];
    const { vs } = stubVectors({
      onIndex: () => {
        expiries.push(readReembedLease(store)!.expiresAt);
      },
    });
    let t = 1_000_000;
    await reembedVectors(store, vs, {
      delayMs: 0,
      batch: 50,
      now: () => (t += 40_000), // 40 s per row, one batch
    });
    // renewed between rows although all three are in one batch
    expect(new Set(expiries).size).toBeGreaterThan(1);
  });

  it("does nothing when the vector store is unavailable", async () => {
    store.insertObservation(make(1));
    const vs = { isAvailable: () => false } as unknown as VectorStore;
    expect(await reembedVectors(store, vs, { delayMs: 0 })).toMatchObject({
      scanned: 0,
      indexed: 0,
      skipped: "unavailable",
    });
  });
});
