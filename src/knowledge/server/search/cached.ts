/**
 * `searchProject` behind the result cache (Phase 4). Call ONLY with a
 * `ProjectScope` that `resolveProject` just authorized: the cache never
 * decides access, it only skips ranking work for an identical request.
 *
 * The key carries the project's current generation (read first), so any
 * mutation that bumps it makes older entries unreachable. A degraded
 * (FTS-only) answer is not cached while an embedder exists — the query
 * embedding failed transiently and the next request should retry it.
 */
import type { SearchResponse } from "../../protocol/index.js";
import { resultCacheKey, type ResultCache } from "../cache.js";
import type { ServerMetrics } from "../metrics.js";
import { searchProject, type SearchProjectArgs } from "./pipeline.js";

export type SearchCache = ResultCache<SearchResponse>;

export async function cachedSearch(
  cache: SearchCache,
  a: SearchProjectArgs & {
    metrics?: Pick<ServerMetrics, "searchStage" | "resultCache">;
  },
): Promise<SearchResponse> {
  const generation = await a.storage.generation(a.ps);
  const key = resultCacheKey({
    tenantId: a.ps.tenantId,
    subject: a.ps.subject,
    projectId: a.ps.projectId,
    generation,
    query: a.req.query,
    mode: a.embedder?.modelKey ?? "fts",
    limit: a.req.limit,
    types: a.req.types,
    author: a.req.author,
    files: a.req.files,
    includeInvalid: a.req.includeInvalid,
  });
  const hit = cache.get(key);
  a.metrics?.resultCache.inc({ result: hit ? "hit" : "miss" });
  if (hit) return hit;
  const r = await searchProject(a);
  if (!r.degraded || !a.embedder) cache.set(key, r);
  return r;
}
