/**
 * The embed queue: claims batches of jobs (SKIP LOCKED leases in Postgres),
 * embeds each document in-process, stores its chunk vectors, and records
 * failures for retry (capped at MAX_EMBED_ATTEMPTS by storage).
 *
 * Bun.SQL has no LISTEN, so a write on this replica calls `wake()` and a
 * poll every `pollMs` covers writes on other replicas. The queue yields to
 * the event loop between documents (and the provider between chunks).
 */
import type { Embedder } from "../../../retrieval/index.js";
import type { ServerMetrics } from "../metrics.js";
import { errorText } from "../redact.js";
import {
  embedQueueScope,
  jobScope,
  type KnowledgeStorage,
} from "../storage/types.js";

export interface EmbedQueueOptions {
  storage: KnowledgeStorage;
  embedder: Embedder;
  batchSize?: number;
  pollMs?: number;
  log?: (msg: string) => void;
  /** Queue wait (claim − enqueue), embedding lag (stored − enqueue), document time. */
  metrics?: Pick<ServerMetrics, "queueWait" | "embeddingLag" | "documentEmbed">;
  /** Clock for the metrics (tests). */
  now?: () => number;
}

export interface EmbedQueue {
  start(): void;
  /**
   * Stop polling; resolves once the document in progress is stored. The
   * rest of the claimed batch is released (claimable at once elsewhere).
   */
  stop(): Promise<void>;
  /** Drain soon (a write happened on this replica). */
  wake(): void;
  /** Claim and process one batch; returns the number of jobs claimed. */
  drainOnce(): Promise<number>;
}

export const EMBED_BATCH_SIZE = 32;
export const EMBED_POLL_MS = 500;

export function createEmbedQueue(opts: EmbedQueueOptions): EmbedQueue {
  const { storage, embedder } = opts;
  const batchSize = opts.batchSize ?? EMBED_BATCH_SIZE;
  const pollMs = opts.pollMs ?? EMBED_POLL_MS;
  const log = opts.log ?? (() => {});
  const m = opts.metrics;
  const clock = opts.now ?? Date.now;
  let running = false;
  let stopping = false;
  let loop: Promise<void> | null = null;
  let wakeUp: (() => void) | null = null;
  let woken = false;
  const model = {
    modelKey: embedder.modelKey,
    dim: embedder.dim,
    dtype: embedder.dtype,
  };

  async function drainOnce(): Promise<number> {
    const jobs = await storage.claimEmbedJobs(embedQueueScope(), batchSize);
    const claimedAt = clock();
    for (const job of jobs) {
      m?.queueWait.observe({}, Math.max(0, claimedAt - job.enqueuedAt) / 1000);
    }
    for (const [i, job] of jobs.entries()) {
      if (stopping) {
        await storage.releaseEmbedJobs(embedQueueScope(), jobs.slice(i));
        break;
      }
      const js = jobScope(job);
      try {
        const t0 = performance.now();
        const [vectors] = await embedder.embedDocuments([job.text]);
        m?.documentEmbed.observe({}, (performance.now() - t0) / 1000);
        await storage.storeVectors(js, job.observationId, vectors ?? [], model);
        m?.embeddingLag.observe(
          {},
          Math.max(0, clock() - job.enqueuedAt) / 1000,
        );
      } catch (e) {
        const msg = errorText(e);
        log(`embed failed for observation ${job.observationId}: ${msg}`);
        await storage.failEmbedJob(js, job.observationId, msg);
      }
      await Bun.sleep(0);
    }
    return jobs.length;
  }

  function idle(): Promise<void> {
    if (woken) {
      woken = false;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const timer = setTimeout(done, pollMs);
      function done() {
        clearTimeout(timer);
        wakeUp = null;
        resolve();
      }
      wakeUp = done;
    });
  }

  async function run(): Promise<void> {
    while (running) {
      let claimed = 0;
      try {
        claimed = await drainOnce();
      } catch (e) {
        log(`embed queue error: ${errorText(e)}`);
      }
      if (!running) break;
      if (claimed < batchSize) await idle();
    }
  }

  return {
    start() {
      if (running) return;
      running = true;
      stopping = false;
      loop = run();
    },
    async stop() {
      running = false;
      stopping = loop !== null;
      wakeUp?.();
      await loop;
      loop = null;
      stopping = false;
    },
    wake() {
      if (wakeUp) wakeUp();
      else woken = true;
    },
    drainOnce,
  };
}
