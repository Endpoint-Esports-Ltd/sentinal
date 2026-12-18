/**
 * Vector coverage reporting (Phase 10 Task 6): `memory stats`,
 * `memory_stats` and `memory reembed --status` must say PLAINLY that vector
 * coverage is partial while the re-embed has rows left to do.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { MemoryStore } from "./store.js";
import { MemoryService } from "./service.js";
import { runStats } from "./cli-commands.js";
import { formatMemoryStats } from "./stats-mcp-tools.js";
import {
  CURRENT_VECTOR_MODEL,
  formatCoverage,
  runReembedStatus,
  vectorCoverage,
} from "./reembed-status.js";
import { REEMBED_LEASE_KEY } from "./reembed.js";

let store: MemoryStore;
beforeEach(() => {
  store = new MemoryStore(":memory:");
});
afterEach(() => store.close());

const add = (i: number) =>
  store.insertObservation({
    sessionId: "s",
    projectPath: "/p",
    timestamp: 1_700_000_000_000 + i,
    type: "decision",
    title: `t${i}`,
    content: "c",
    filePaths: [],
    tags: [],
    metadata: {},
  }).id;

const cover = (id: number, model = CURRENT_VECTOR_MODEL) =>
  store
    .getRawDb()
    .prepare("INSERT INTO observation_vector_meta VALUES (?, ?, 1, ?)")
    .run(id, model, Date.now());

describe("vectorCoverage", () => {
  it("counts rows with current-model vectors only", () => {
    const a = add(1);
    const b = add(2);
    add(3);
    cover(a);
    cover(b, "old-model|fp32|384");
    expect(vectorCoverage(store)).toEqual({
      modelKey: CURRENT_VECTOR_MODEL,
      total: 3,
      covered: 1,
      missing: 2,
      runningPid: null,
    });
  });

  it("reports the live lease holder as the running re-embed", () => {
    add(1);
    store.setSetting(
      REEMBED_LEASE_KEY,
      JSON.stringify({ pid: process.ppid, expiresAt: Date.now() + 60_000 }),
    );
    expect(vectorCoverage(store)!.runningPid).toBe(process.ppid);
  });
});

describe("formatCoverage", () => {
  it("says PARTIAL with counts and what search does meanwhile", () => {
    const text = formatCoverage({
      modelKey: CURRENT_VECTOR_MODEL,
      total: 10,
      covered: 4,
      missing: 6,
      runningPid: 123,
    }).join("\n");
    expect(text).toContain("PARTIAL");
    expect(text).toContain("4 of 10");
    expect(text).toContain("6 observations");
    expect(text).toContain("pid 123");
    expect(text.toLowerCase()).toContain("keyword");
  });

  it("says complete when nothing is missing", () => {
    const text = formatCoverage({
      modelKey: CURRENT_VECTOR_MODEL,
      total: 2,
      covered: 2,
      missing: 0,
      runningPid: null,
    }).join("\n");
    expect(text).toContain("complete");
    expect(text).not.toContain("PARTIAL");
  });

  it("tells how to resume when partial and nothing is running", () => {
    const text = formatCoverage({
      modelKey: CURRENT_VECTOR_MODEL,
      total: 2,
      covered: 0,
      missing: 2,
      runningPid: null,
    }).join("\n");
    expect(text).toContain("sentinal memory reembed");
  });
});

describe("stats surfaces coverage", () => {
  it("store.getStats() carries vectorCoverage", () => {
    add(1);
    expect(store.getStats().vectorCoverage?.missing).toBe(1);
  });

  it("`memory stats` (CLI) says coverage is partial", () => {
    add(1);
    expect(runStats(new MemoryService(store))).toContain("PARTIAL");
  });

  it("`memory_stats` (MCP) says coverage is partial", () => {
    add(1);
    expect(formatMemoryStats(store.getStats())).toContain("PARTIAL");
  });

  it("`memory reembed --status` reports coverage", () => {
    cover(add(1));
    add(2);
    const text = runReembedStatus(store);
    expect(text).toContain("1 of 2");
    expect(text).toContain("PARTIAL");
  });
});
