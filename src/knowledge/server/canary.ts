/**
 * Recall canary (Phase 4 Task 11): recall@10 of the HNSW path against an
 * exact scan of the same project, on a fixed query set.
 *
 * Queries are a sample of the project's own titles, evenly spaced by id
 * among the newest `CANARY_POOL` rows (deterministic for a given dataset),
 * embedded ONCE; each runs vector-only (no FTS terms) with the plan forced
 * to `hnsw` and to `exact`. The result feeds three gauges (recall, last run,
 * pass) and a warn log below the threshold. The canary only reads: it never
 * marks rows used (no auto-promotion), so it needs no audit entry.
 *
 * Triggers: `POST /v1/projects/{pid}/admin/canary`, the one-shot CLI
 * `knowledge-server canary` (exit 1 below the threshold — a CronJob), and an
 * optional in-process interval over configured targets (default off).
 */
import type { Embedder } from "../../retrieval/index.js";
import type { CanaryResponse } from "../protocol/server-admin.js";
import type { AppLog } from "./app.js";
import type { ServerMetrics } from "./metrics.js";
import type {
  Candidate,
  KnowledgeStorage,
  ProjectScope,
} from "./storage/types.js";

export const CANARY_THRESHOLD = 0.95;
export const CANARY_QUERIES = 20;
export const CANARY_K = 10;
export const CANARY_POOL = 500;

/** Share of `exact`'s top-k that `other` also returns in its top-k. */
export function recallAtK(
  exact: readonly number[],
  other: readonly number[],
  k: number,
): number {
  const want = exact.slice(0, k);
  if (want.length === 0) return 1;
  const got = new Set(other.slice(0, k));
  return want.filter((id) => got.has(id)).length / want.length;
}

/** Up to `n` rows evenly spaced by ascending id (first and last included). */
export function canarySample<T extends Pick<Candidate, "id">>(
  rows: readonly T[],
  n: number,
): T[] {
  const sorted = [...rows].sort((a, b) => a.id - b.id);
  if (sorted.length <= n) return sorted;
  if (n <= 1) return sorted.slice(0, n);
  const step = (sorted.length - 1) / (n - 1);
  return Array.from({ length: n }, (_, i) => sorted[Math.round(i * step)]!);
}

export interface CanaryArgs {
  storage: KnowledgeStorage;
  embedder: Embedder;
  ps: ProjectScope;
  metrics?: Pick<
    ServerMetrics,
    "recallCanary" | "recallCanaryLastRun" | "recallCanaryPass"
  >;
  log?: AppLog;
  now?: () => number;
  queries?: number;
  threshold?: number;
}

export async function runRecallCanary(a: CanaryArgs): Promise<CanaryResponse> {
  const threshold = a.threshold ?? CANARY_THRESHOLD;
  const sample = canarySample(
    await a.storage.recent(a.ps, CANARY_POOL),
    a.queries ?? CANARY_QUERIES,
  );
  const base = {
    terms: [] as string[],
    modelId: a.embedder.modelKey,
    limit: CANARY_K,
  };
  let plan: CanaryResponse["plan"] = "exact";
  let total = 0;
  if (sample.length > 0) {
    const vectors = await a.embedder.embedQueries(sample.map((r) => r.title));
    const routed = await a.storage.searchCandidates(a.ps, {
      ...base,
      queryVector: vectors[0]!,
    });
    if (routed.plan === "hnsw") plan = "hnsw";
    for (const queryVector of vectors) {
      const [exact, hnsw] = await Promise.all([
        a.storage.searchCandidates(a.ps, {
          ...base,
          queryVector,
          forcePlan: "exact",
        }),
        a.storage.searchCandidates(a.ps, {
          ...base,
          queryVector,
          forcePlan: "hnsw",
        }),
      ]);
      total += recallAtK(
        exact.vector.map((c) => c.id),
        hnsw.vector.map((c) => c.id),
        CANARY_K,
      );
    }
  }
  const recall = sample.length > 0 ? total / sample.length : 1;
  const pass = recall >= threshold;
  const ranAt = (a.now ?? Date.now)();
  a.metrics?.recallCanary.set({}, recall);
  a.metrics?.recallCanaryLastRun.set({}, Math.floor(ranAt / 1000));
  a.metrics?.recallCanaryPass.set({}, pass ? 1 : 0);
  if (!pass) {
    a.log?.("warn", "recall canary below threshold", {
      recallAt10: recall,
      threshold,
      queries: sample.length,
      plan,
    });
  }
  return {
    recallAt10: recall,
    queries: sample.length,
    threshold,
    pass,
    plan,
  };
}
