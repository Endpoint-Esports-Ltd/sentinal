/**
 * Re-embed (Phase 10): fill `observation_vectors_v2` for every observation
 * with no vectors from the current model — newest first (they matter most),
 * one observation per tick with a pacing delay so the sidecar's event loop
 * stays responsive for hooks.
 *
 * - **Resumable:** `observation_vector_meta` is the cursor; an interrupted
 *   run (abort signal, restart) continues with the rows still missing.
 * - **Single-flight:** one run per process (module-level flag).
 * - **Cross-process lease:** `settings.reembed_lease = {pid, expiresAt}`,
 *   taken under `BEGIN IMMEDIATE`, renewed every batch (2 min TTL), released
 *   at the end — so `sentinal memory reembed` and the sidecar never embed
 *   concurrently. A lease whose holder is dead or expired is taken over.
 * - Per-row failures are counted, never fatal, and not retried in the run:
 *   a keyset cursor (`id < last visited`) visits each row once, so a run
 *   terminates even when an index call records no vectors.
 */

import type { MemoryStore } from "./store.js";
import type { VectorStore } from "./vector-store.js";

export const REEMBED_LEASE_KEY = "reembed_lease";
const LEASE_TTL_MS = 120_000;
/** Renew at least this often, whatever the batch size or model speed. */
const LEASE_RENEW_MS = LEASE_TTL_MS / 4;
const PROGRESS_EVERY = 100;

export interface ReembedOptions {
  /** Pause between observations in ms (default 25). */
  delayMs?: number;
  /** Ids fetched per batch (default 50). */
  batch?: number;
  log?: (msg: string) => void;
  signal?: AbortSignal;
  /** Clock (tests). Default Date.now. */
  now?: () => number;
}

export interface ReembedResult {
  /** Observations missing vectors when the run started. */
  scanned: number;
  indexed: number;
  failed: number;
  aborted: boolean;
  /** Set when the run did not start. */
  skipped?: "unavailable" | "running" | "lease";
  /** Pid holding the lease (`skipped: "lease"`). */
  holder?: number;
}

export interface ReembedLease {
  pid: number;
  expiresAt: number;
}

let running = false;

const empty = (extra: Partial<ReembedResult> = {}): ReembedResult => ({
  scanned: 0,
  indexed: 0,
  failed: 0,
  aborted: false,
  ...extra,
});

export function readReembedLease(store: MemoryStore): ReembedLease | null {
  try {
    const raw = store.getSetting(REEMBED_LEASE_KEY);
    if (!raw) return null;
    const v = JSON.parse(raw) as Partial<ReembedLease>;
    return typeof v.pid === "number" && typeof v.expiresAt === "number"
      ? { pid: v.pid, expiresAt: v.expiresAt }
      : null;
  } catch {
    return null;
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The lease holder if another live process holds an unexpired lease. */
export function activeLeaseHolder(
  store: MemoryStore,
  now = Date.now(),
): number | null {
  const lease = readReembedLease(store);
  if (!lease || lease.pid === process.pid) return null;
  return lease.expiresAt > now && alive(lease.pid) ? lease.pid : null;
}

/** Take or renew the lease; returns the other holder's pid on refusal. */
function takeLease(store: MemoryStore, now = Date.now()): number | null {
  const db = store.getRawDb();
  let holder: number | null = null;
  db.transaction(() => {
    holder = activeLeaseHolder(store, now);
    if (holder !== null) return;
    store.setSetting(
      REEMBED_LEASE_KEY,
      JSON.stringify({
        pid: process.pid,
        expiresAt: now + LEASE_TTL_MS,
      }),
    );
  }).immediate();
  return holder;
}

function releaseLease(store: MemoryStore): void {
  try {
    if (readReembedLease(store)?.pid === process.pid) {
      store.deleteSetting(REEMBED_LEASE_KEY);
    }
  } catch {
    /* closed DB — the lease expires on its own */
  }
}

/**
 * Ids missing vectors for `modelKey`, newest first, strictly below `before`
 * (a keyset cursor: every row is visited at most once per run, so a run
 * always terminates — even when an index call records nothing).
 */
export function missingVectorIds(
  store: MemoryStore,
  modelKey: string,
  limit: number,
  before: number = Number.MAX_SAFE_INTEGER,
): number[] {
  const rows = store
    .getRawDb()
    .prepare(
      `SELECT id FROM observations
       WHERE id < ?
         AND id NOT IN (SELECT observation_id FROM observation_vector_meta WHERE model_id = ?)
       ORDER BY id DESC LIMIT ?`,
    )
    .all(before, modelKey, limit) as { id: number }[];
  return rows.map((r) => r.id);
}

export function countMissingVectors(
  store: MemoryStore,
  modelKey: string,
): number {
  return (
    store
      .getRawDb()
      .prepare(
        `SELECT COUNT(*) AS n FROM observations
         WHERE id NOT IN (SELECT observation_id FROM observation_vector_meta WHERE model_id = ?)`,
      )
      .get(modelKey) as { n: number }
  ).n;
}

export async function reembedVectors(
  store: MemoryStore,
  vectorStore: VectorStore,
  opts: ReembedOptions = {},
): Promise<ReembedResult> {
  if (!vectorStore.isAvailable()) return empty({ skipped: "unavailable" });
  if (running) return empty({ skipped: "running" });
  running = true;
  try {
    const holder = takeLease(store, (opts.now ?? Date.now)());
    if (holder !== null) return empty({ skipped: "lease", holder });
    try {
      return await run(store, vectorStore, opts);
    } finally {
      releaseLease(store);
    }
  } finally {
    running = false;
  }
}

async function run(
  store: MemoryStore,
  vectorStore: VectorStore,
  opts: ReembedOptions,
): Promise<ReembedResult> {
  const delayMs = opts.delayMs ?? 25;
  const batch = opts.batch ?? 50;
  const modelKey = vectorStore.modelKey;
  const result = empty({ scanned: countMissingVectors(store, modelKey) });
  let cursor = Number.MAX_SAFE_INTEGER;
  let done = 0;
  let first = true;
  const clock = opts.now ?? Date.now;
  let renewedAt = clock();
  /** Renew the lease; false when another process took it (then yield). */
  const renew = (): boolean => {
    renewedAt = clock();
    return takeLease(store, renewedAt) === null;
  };

  outer: for (;;) {
    const ids = missingVectorIds(store, modelKey, batch, cursor);
    if (ids.length === 0) break;
    for (const id of ids) {
      cursor = id;
      if (opts.signal?.aborted) {
        result.aborted = true;
        break outer;
      }
      if (!first && delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
      first = false;
      // by time too: a slow model must not let a 50-row batch outlive the TTL
      if (clock() - renewedAt >= LEASE_RENEW_MS && !renew()) break outer;
      const obs = store.getObservation(id);
      try {
        if (!obs) throw new Error("gone");
        await vectorStore.indexObservation(obs);
        result.indexed++;
      } catch {
        result.failed++;
      }
      if (++done % PROGRESS_EVERY === 0) {
        opts.log?.(`re-embed: ${done}/${result.scanned}`);
      }
    }
    if (!renew()) break; // renewal refused: yield
  }

  opts.log?.(
    `re-embed ${result.aborted ? "interrupted" : "complete"}: indexed ${result.indexed} of ${result.scanned}` +
      (result.failed > 0 ? `, ${result.failed} failed` : ""),
  );
  return result;
}
