/**
 * Restore on `buildSessionContext` (Phase 10 Task 9): an id index of pinned /
 * shared + recent + hybrid + entity items, packed to a token budget, with
 * stale-citation labels and a memory_get footer.
 */

import { describe, it, expect, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { citationHash } from "../retrieval/citations.js";
import { MemoryStore } from "./store.js";
import { MemoryService } from "./service.js";
import { writeSharedMemory } from "./shared.js";
import type { CreateObservation } from "./types.js";
import {
  buildRestoreLists,
  buildSemanticQuery,
  restoreContext,
} from "./restore.js";

const git = (cwd: string, ...args: string[]) =>
  spawnSync("git", args, { cwd, encoding: "utf-8" });

let store: MemoryStore;
let service: MemoryService;
let ws: string;

beforeEach(() => {
  store = new MemoryStore(":memory:");
  service = new MemoryService(store);
  ws = mkdtempSync(join(tmpdir(), "sentinal-restore-shape-"));
});
afterEach(() => {
  service.close();
  rmSync(ws, { recursive: true, force: true });
  delete process.env.SENTINAL_RESTORE_BUDGET_TOKENS;
});

function add(over: Partial<CreateObservation> = {}): number {
  return store.insertObservation({
    sessionId: "s",
    projectPath: ws,
    timestamp: Date.now() - 60_000,
    type: "decision",
    title: "A decision",
    content: "content",
    filePaths: [],
    tags: [],
    metadata: {},
    ...over,
  }).id;
}

function initRepo(): void {
  git(ws, "init", "-q", "-b", "main");
  git(ws, "config", "user.email", "t@example.com");
  git(ws, "config", "user.name", "t");
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, "src/x.ts"), "v1\n");
  writeFileSync(join(ws, "src/y.ts"), "y\n");
  git(ws, "add", ".");
  git(ws, "commit", "-qm", "init");
}

describe("restoreContext — shape", () => {
  it("renders header, project, one #id [type] title line per item, footer", async () => {
    const a = add({ title: "Chose keyset pagination" });
    const b = add({ type: "fix", title: "Fixed cursor drift" });
    const r = await restoreContext(service, { projectPath: ws });
    expect(r.hasMemory).toBe(true);
    expect(r.observationCount).toBe(2);
    const md = r.markdown;
    expect(md.startsWith("## Sentinal Memory Context")).toBe(true);
    expect(md).toContain(`**Project:** ${ws}`);
    expect(md).toMatch(
      new RegExp(`^#${a} \\[decision\\] Chose keyset pagination`, "m"),
    );
    expect(md).toMatch(new RegExp(`^#${b} \\[fix\\] Fixed cursor drift`, "m"));
    expect(md).toContain("Use memory_get with these ids for full text.");
  });

  it("empty project → no memory, empty markdown", async () => {
    const r = await restoreContext(service, { projectPath: ws });
    expect(r).toEqual({ markdown: "", observationCount: 0, hasMemory: false });
  });

  it("hides invalidated observations", async () => {
    add({ title: "Still true" });
    const gone = add({ title: "No longer true" });
    store.invalidate(gone, Date.now() - 1000);
    const r = await restoreContext(service, { projectPath: ws });
    expect(r.markdown).toContain("Still true");
    expect(r.markdown).not.toContain("No longer true");
  });

  it("labels an item whose cited file changed; fresh citations get no label", async () => {
    initRepo();
    const stale = add({ title: "Cites x" });
    const fresh = add({ title: "Cites y" });
    store.setCitations(stale, [
      { path: "src/x.ts", contentHash: citationHash("v1\n") },
    ]);
    store.setCitations(fresh, [
      { path: "src/y.ts", contentHash: citationHash("y\n") },
    ]);
    writeFileSync(join(ws, "src/x.ts"), "v2\n");
    const r = await restoreContext(service, {
      projectPath: ws,
      workspacePath: ws,
    });
    const line = (t: string) =>
      r.markdown.split("\n").find((l) => l.includes(t))!;
    expect(line("Cites x")).toContain("⚠ stale citation: src/x.ts");
    expect(line("Cites y")).not.toContain("⚠");
  });

  it("an old observation on a changed file is restored via the entity list", async () => {
    initRepo();
    const old = add({
      title: "Old note about x",
      filePaths: ["src/x.ts"],
      timestamp: Date.now() - 400 * 86_400_000,
    });
    for (let i = 0; i < 15; i++) add({ title: `Newer ${i}` });
    writeFileSync(join(ws, "src/x.ts"), "v2\n");
    const r = await restoreContext(service, {
      projectPath: ws,
      workspacePath: ws,
    });
    expect(r.markdown).toContain(`#${old} [decision] Old note about x`);
  });

  it("shared items render without an id fetch hint", async () => {
    writeSharedMemory(ws, [
      {
        type: "pattern",
        title: "Shared convention",
        content: "c",
        tags: [],
        filePaths: [],
        createdAt: "2026-03-15",
      },
    ]);
    const r = await restoreContext(service, { projectPath: ws });
    const line = r.markdown
      .split("\n")
      .find((l) => l.includes("Shared convention"))!;
    expect(line).toBeDefined();
    expect(line).not.toMatch(/#-?\d+/);
    expect(line).toContain("[pattern]");
  });

  it("packs to SENTINAL_RESTORE_BUDGET_TOKENS", async () => {
    for (let i = 0; i < 10; i++)
      add({ title: `Item number ${i} with a longer title` });
    const full = await restoreContext(service, { projectPath: ws });
    process.env.SENTINAL_RESTORE_BUDGET_TOKENS = "60";
    const small = await restoreContext(service, { projectPath: ws });
    expect(small.observationCount).toBeGreaterThan(0);
    expect(small.observationCount).toBeLessThan(full.observationCount);
  });

  it("maxOutputLength still caps the markdown", async () => {
    for (let i = 0; i < 10; i++) add({ title: `Item ${i} `.repeat(10) });
    const r = await restoreContext(service, {
      projectPath: ws,
      maxOutputLength: 300,
    });
    expect(r.markdown.length).toBeLessThanOrEqual(300);
    expect(r.markdown).toContain("*(truncated)*");
  });
});

describe("buildRestoreLists", () => {
  it("returns pinned core, recent, hybrid and entity lists", async () => {
    const pinned = add({ title: "Pinned rule", metadata: { pinned: true } });
    const hit = add({ title: "ledger cursor walk", content: "ledger" });
    const file = add({ title: "touches z", filePaths: ["src/z.ts"] });
    const lists = await buildRestoreLists(service, {
      projectPath: ws,
      query: "ledger",
      changedFiles: ["src/z.ts"],
    });
    expect(lists.core.map((o) => o.id)).toEqual([pinned]);
    expect(lists.recent.map((o) => o.id)).toContain(hit);
    expect(lists.hybrid.map((o) => o.id)).toContain(hit);
    expect(lists.entityHits.map((o) => o.id)).toEqual([file]);
  });

  it("`before` hides later observations from every list", async () => {
    const early = add({ title: "early ledger", timestamp: 1_000 });
    add({ title: "late ledger", timestamp: 5_000, filePaths: ["src/z.ts"] });
    const lists = await buildRestoreLists(service, {
      projectPath: ws,
      query: "ledger",
      changedFiles: ["src/z.ts"],
      before: 2_000,
    });
    const all = [...lists.recent, ...lists.hybrid, ...lists.entityHits].map(
      (o) => o.id,
    );
    expect(new Set(all)).toEqual(new Set([early]));
  });
});

describe("buildSemanticQuery — git inputs", () => {
  it("adds branch words and changed files; never empty; ≤ 500 chars", () => {
    initRepo();
    git(ws, "checkout", "-qb", "feat/ledger-sync");
    writeFileSync(join(ws, "src/x.ts"), "v2\n");
    const q = buildSemanticQuery(ws);
    expect(q).toContain("ledger sync");
    expect(q).toContain("src/x.ts");
    expect(q.length).toBeLessThanOrEqual(500);
  });

  it("falls back to the project basename outside git", () => {
    expect(buildSemanticQuery(ws).length).toBeGreaterThan(0);
  });
});

describe("restoreContext on the sidecar path", () => {
  it("reads git asynchronously (never spawnSync on /context)", async () => {
    const src = await Bun.file(new URL("./restore.ts", import.meta.url)).text();
    const body = src.slice(
      src.indexOf("export async function restoreContext("),
    );
    expect(body.slice(0, 1200)).toContain("await gitRestoreInputsAsync(");
  });
});
