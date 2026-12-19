/**
 * Memory MCP Tools — maintenance
 *
 * `memory_maintain`, split out of `./mcp-tools.ts` purely for file length
 * (Task 9 of docs/plans/2026-09-02-audit-medium-remediation.md), following
 * the `src/spec/mcp-tools.ts` precedent: the parent keeps the single
 * `registerMemoryTools` entry point, so no import path changes anywhere.
 *
 * Registered UNCONDITIONALLY (M6b): in sidecar/client mode (`store: null`)
 * the handler opens a scoped direct `MemoryStore` per call and closes it in
 * a `finally`.
 *
 * WHY no sidecar route instead: maintenance is a destructive, rare, explicit
 * operation — the sidecar's warm-state benefit (~100ms cold-open saved) is
 * irrelevant here, and the direct open is CORRECT because `new MemoryStore()`
 * resolves the same `getDbPath()` database the sidecar serves. SQLite runs
 * in WAL mode (set in the MemoryStore constructor), which explicitly allows
 * this second connection to open and write while the sidecar holds the DB
 * open — verified by maintain-mcp-tools.test.ts.
 */

import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Database } from "bun:sqlite";
import { MemoryStore } from "./store.js";
import { VectorStore, loadCustomSqlite } from "./vector-store.js";
import { EmbeddingService } from "./embeddings.js";
import { mcpText } from "../mcp/helpers.js";
import { requiredEnum } from "../utils/schema.js";
import { decayQualityScores } from "./maintenance.js";
import {
  remoteMaintain,
  type RemoteMaintainDeps,
} from "../knowledge/client/admin.js";

/** Test seam for the remote half (Phase 6); production uses process.env. */
export type MaintainRemoteDeps = Partial<
  Omit<RemoteMaintainDeps, "db" | "action" | "threshold" | "dryRun">
>;

/**
 * Projects routed to a knowledge server (V17 `knowledge_sync_state`): their
 * rows are the server's to maintain, so local decay/prune never touch them.
 * Empty in local mode (and before V17), which leaves behaviour unchanged.
 */
function routedProjects(db: Database): { paths: string[]; routes: string[] } {
  try {
    const rows = db
      .prepare("SELECT DISTINCT project_path, route FROM knowledge_sync_state")
      .all() as Array<{ project_path: string; route: string }>;
    return {
      paths: [...new Set(rows.map((r) => r.project_path))],
      routes: [...new Set(rows.map((r) => r.route))],
    };
  } catch {
    return { paths: [], routes: [] };
  }
}

/**
 * Phase 6: the routed projects' maintenance runs on their server
 * (`POST …/admin/maintain`, `remoteMaintain`), one line per project.
 */
async function serverNote(
  db: Database,
  args: MaintainArgs,
  remote: MaintainRemoteDeps,
): Promise<string> {
  const lines = await remoteMaintain({
    env: process.env,
    ...remote,
    db,
    action: args.action,
    threshold: args.prune_threshold,
    dryRun: args.dry_run ?? false,
  });
  return lines.length === 0
    ? ""
    : `\n\nRows of projects routed to a knowledge server were left untouched locally. Knowledge server:\n${lines.join("\n")}`;
}

const ROLLBACK = new Error("dry-run rollback");

/** `decayQualityScores` with routed rows restored (exact counts, dry run too). */
function decayExcluding(
  store: MemoryStore,
  paths: string[],
  dryRun: boolean,
): { decayed: number; updated: number } {
  if (paths.length === 0) return decayQualityScores(store, { dryRun });
  const db = store.getRawDb();
  const marks = paths.map(() => "?").join(",");
  let out = { decayed: 0, updated: 0 };
  try {
    db.transaction(() => {
      const snap = db
        .prepare(
          `SELECT id, quality_score FROM observations WHERE project_path IN (${marks})`,
        )
        .all(...paths) as Array<{ id: number; quality_score: number }>;
      const r = decayQualityScores(store, { dryRun: false });
      const restore = db.prepare(
        "UPDATE observations SET quality_score = ? WHERE id = ? AND quality_score != ?",
      );
      let restored = 0;
      for (const s of snap) {
        restored += restore.run(s.quality_score, s.id, s.quality_score).changes;
      }
      out = {
        decayed: r.decayed - restored,
        updated: dryRun ? 0 : r.updated - restored,
      };
      if (dryRun) throw ROLLBACK;
    })();
  } catch (e) {
    if (e !== ROLLBACK) throw e;
  }
  return out;
}

// --- Maintain ---

const MAINTAIN_ACTIONS = ["decay", "prune", "stats"] as const;

interface MaintainArgs {
  action: (typeof MAINTAIN_ACTIONS)[number];
  prune_threshold?: number;
  dry_run?: boolean;
}

export function registerMaintainTool(
  server: McpServer,
  store: MemoryStore | null,
  remote: MaintainRemoteDeps = {},
): void {
  server.tool(
    "memory_maintain",
    "Maintain memory quality: decay scores, prune low-quality observations, or view quality distribution. DESTRUCTIVE: prune permanently deletes observations below the quality threshold — irrecoverable. Use dry_run to preview first.",
    {
      action: requiredEnum(
        MAINTAIN_ACTIONS,
        "Action: decay (reduce scores by age), prune (delete low-quality), stats (quality distribution)",
      ),
      prune_threshold: z
        .number()
        .min(0)
        .max(1)
        .optional()
        .describe("Prune observations below this quality score (default 0.15)"),
      dry_run: z
        .boolean()
        .optional()
        .describe("Preview without changes (default false)"),
    },
    async (args: MaintainArgs) => {
      // Client mode: open a scoped store on the shared DB for this one call.
      const owned = store ? null : await openScopedStore();
      const activeStore = store ?? owned!;
      try {
        const text = runMaintainAction(activeStore, args);
        const note = await serverNote(activeStore.getRawDb(), args, remote);
        return mcpText(text + note);
      } finally {
        owned?.close();
      }
    },
  );
}

/**
 * Open a per-call direct store on the sidecar's DB (same `getDbPath()`), and
 * best-effort load the vec0 extension on that connection so a prune can also
 * delete the pruned observations' vector rows (M6a). If sqlite-vec is
 * unavailable, vector cleanup degrades gracefully (see ./vector-cleanup.ts).
 */
async function openScopedStore(): Promise<MemoryStore> {
  loadCustomSqlite();
  const scoped = new MemoryStore();
  const vec = new VectorStore(scoped.getRawDb(), new EmbeddingService());
  await vec.initialize();
  return scoped;
}

function runMaintainAction(
  store: MemoryStore,
  { action, prune_threshold, dry_run }: MaintainArgs,
): string {
  const dryRun = dry_run ?? false;
  const db = store.getRawDb();
  const routed = routedProjects(db);
  const notRouted =
    routed.paths.length === 0
      ? ""
      : ` AND project_path NOT IN (${routed.paths.map(() => "?").join(",")})`;

  if (action === "decay") {
    const result = decayExcluding(store, routed.paths, dryRun);
    const prefix = dryRun ? "[DRY RUN] " : "";
    return `${prefix}Quality decay complete: ${result.decayed} observations would decay, ${result.updated} updated.`;
  }

  if (action === "prune") {
    const threshold = prune_threshold ?? 0.15;

    if (dryRun) {
      const row = db
        .prepare(
          `SELECT COUNT(*) as count FROM observations WHERE quality_score < ?${notRouted}`,
        )
        .get(threshold, ...routed.paths) as { count: number };
      return `[DRY RUN] Would prune ${row.count} observations with quality_score < ${threshold}.`;
    }

    // Collect the doomed IDs first, then delete through the store so each
    // observation's vector rows are removed with it (M6a) — a raw DELETE
    // here would orphan rows in `observation_vectors`.
    const doomed = db
      .prepare(
        `SELECT id FROM observations WHERE quality_score < ?${notRouted}`,
      )
      .all(threshold, ...routed.paths) as { id: number }[];
    const pruned = store.deleteObservationsByIds(doomed.map((r) => r.id));
    const countAfter = (
      db.prepare("SELECT COUNT(*) as count FROM observations").get() as {
        count: number;
      }
    ).count;

    return `Pruned ${pruned} observations with quality_score < ${threshold}. ${countAfter} remaining.`;
  }

  // stats action
  const buckets = [
    { label: "0.0–0.2", min: 0, max: 0.2 },
    { label: "0.2–0.4", min: 0.2, max: 0.4 },
    { label: "0.4–0.6", min: 0.4, max: 0.6 },
    { label: "0.6–0.8", min: 0.6, max: 0.8 },
    { label: "0.8–1.0", min: 0.8, max: 1.01 },
  ];

  const lines = ["## Quality Score Distribution", ""];
  let total = 0;
  for (const bucket of buckets) {
    const row = db
      .prepare(
        "SELECT COUNT(*) as count FROM observations WHERE quality_score >= ? AND quality_score < ?",
      )
      .get(bucket.min, bucket.max) as { count: number };
    lines.push(`- **${bucket.label}:** ${row.count}`);
    total += row.count;
  }
  lines.push("", `**Total:** ${total} observations`);

  return lines.join("\n");
}
