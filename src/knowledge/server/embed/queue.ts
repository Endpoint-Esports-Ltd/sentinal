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
}

export interface EmbedQueue {
  start(): void;
  /** Stop polling; resolves after the current batch finishes. */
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
  let running = false;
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
    for (const job of jobs) {
      const js = jobScope(job);
      try {
        const [vectors] = await embedder.embedDocuments([job.text]);
        await storage.storeVectors(js, job.observationId, vectors ?? [], model);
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
      loop = run();
    },
    async stop() {
      running = false;
      wakeUp?.();
      await loop;
      loop = null;
    },
    wake() {
      if (wakeUp) wakeUp();
      else woken = true;
    },
    drainOnce,
  };
}
