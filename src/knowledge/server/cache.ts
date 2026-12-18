/**
 * Search result cache (Phase 4): a per-replica LRU with a TTL.
 *
 * Isolation lives in the key: tenant, subject, project and the project's
 * generation are always part of it, so two subjects never share an entry
 * (private rows differ per author) and any mutation that bumps the
 * generation makes every older entry unreachable. Callers look up ONLY
 * after `resolveProject` authorized the request — a warm cache never
 * answers a revoked token or a moved project.
 */

export interface ResultCacheKeyInput {
  tenantId: string;
  subject: string;
  projectId: string;
  generation: number;
  query: string;
  /** Ranking mode: the embedding model key, or "fts" without vectors. */
  mode: string;
  limit: number;
  types?: readonly string[];
  author?: string;
  files?: readonly string[];
  includeInvalid?: boolean;
}

const sorted = (xs: readonly string[] | undefined) =>
  xs ? [...xs].sort() : null;

/** A collision-free key (JSON array of the normalized fields). */
export function resultCacheKey(k: ResultCacheKeyInput): string {
  return JSON.stringify([
    k.tenantId,
    k.subject,
    k.projectId,
    k.generation,
    k.query.trim().replace(/\s+/g, " ").toLowerCase(),
    k.mode,
    k.limit,
    sorted(k.types),
    k.author ?? null,
    sorted(k.files),
    k.includeInvalid ?? false,
  ]);
}

export interface ResultCacheOptions {
  /** Maximum entries; 0 disables the cache. Default 2,000. */
  max?: number;
  /** Entry lifetime. Default 60 s. */
  ttlMs?: number;
  now?: () => number;
}

export interface ResultCache<V> {
  get(key: string): V | undefined;
  set(key: string, value: V): void;
  stats(): { hits: number; misses: number; size: number };
}

export const DEFAULT_CACHE_MAX = 2000;
export const DEFAULT_CACHE_TTL_MS = 60_000;

export function createResultCache<V>(
  opts: ResultCacheOptions = {},
): ResultCache<V> {
  const max = opts.max ?? DEFAULT_CACHE_MAX;
  const ttl = opts.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const now = opts.now ?? Date.now;
  // Map iteration order = insertion order: the first key is the LRU one.
  const entries = new Map<string, { value: V; expires: number }>();
  let hits = 0;
  let misses = 0;
  return {
    get(key) {
      const e = entries.get(key);
      if (!e || e.expires <= now()) {
        if (e) entries.delete(key);
        misses++;
        return undefined;
      }
      entries.delete(key);
      entries.set(key, e);
      hits++;
      return e.value;
    },
    set(key, value) {
      if (max <= 0) return;
      entries.delete(key);
      entries.set(key, { value, expires: now() + ttl });
      while (entries.size > max) {
        entries.delete(entries.keys().next().value!);
      }
    },
    stats: () => ({ hits, misses, size: entries.size }),
  };
}
