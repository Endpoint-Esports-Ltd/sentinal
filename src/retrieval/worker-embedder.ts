/**
 * Main-thread proxy for an embedder running in a Bun `Worker`
 * (embedder-worker.ts). Same `Embedder` interface as `createEmbedder`, so
 * the server (Phase 2) and the sidecar (Phase 10) can choose either.
 *
 * The query LRU lives here, so cache hits never cross the thread boundary.
 * Proven under `bun` from source; inside a `bun build --compile` binary the
 * worker file and the loader module must be added as extra entrypoints
 * (Phase 2 verifies that for the server binary).
 */

import type { Embedder } from "./embedder.js";
import type {
  WorkerEmbedderOptions,
  WorkerRequest,
  WorkerResponse,
} from "./embedder-worker.js";
import {
  DEFAULT_MODEL,
  assertDtype,
  getModel,
  vectorModelKey,
} from "./models.js";
import { LruCache, queryCacheKey } from "./query-cache.js";

export interface CreateWorkerEmbedderOptions extends WorkerEmbedderOptions {
  /** Module URL exporting `loadTransformers()` (e.g. native-deps.ts). */
  loaderModule: string;
  /** Override the worker script URL. */
  workerUrl?: string | URL;
}

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
};

export function createWorkerEmbedder(
  opts: CreateWorkerEmbedderOptions,
): Embedder {
  const { loaderModule, workerUrl, ...options } = opts;
  const spec = options.model ? getModel(options.model) : DEFAULT_MODEL;
  const dtype = assertDtype(spec, options.dtype ?? spec.dtype);
  const cache = new LruCache<Float32Array>(options.queryCacheSize ?? 1000);
  const pending = new Map<number, Pending>();
  let nextId = 1;
  let closed = false;
  let worker: Worker | null = null;

  function start(): Worker {
    if (worker) return worker;
    const w = new Worker(
      workerUrl ?? new URL("./embedder-worker.ts", import.meta.url),
    );
    w.onmessage = (ev: MessageEvent<WorkerResponse>) => {
      const res = ev.data;
      const p = pending.get(res.id);
      if (!p) return;
      pending.delete(res.id);
      if (res.ok) p.resolve(res.result);
      else p.reject(new Error(res.error));
    };
    w.onerror = (ev) => {
      const err = new Error(`embedder worker error: ${ev.message}`);
      for (const p of pending.values()) p.reject(err);
      pending.clear();
    };
    const init: WorkerRequest = {
      type: "init",
      options: { ...options, dtype },
      loaderModule,
    };
    w.postMessage(init);
    worker = w;
    return w;
  }

  function call<T>(
    req:
      { type: "queries" | "documents"; texts: string[] } | { type: "warmup" },
  ): Promise<T> {
    if (closed) return Promise.reject(new Error("embedder worker is closed"));
    const w = start();
    const id = nextId++;
    return new Promise<T>((resolve, reject) => {
      pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      w.postMessage({ id, ...req } as WorkerRequest);
    });
  }

  return {
    id: spec.id,
    dim: spec.dim,
    dtype,
    modelKey: vectorModelKey(spec, dtype),

    async embedQueries(texts) {
      if (texts.length === 0) return [];
      const keys = texts.map((t) => queryCacheKey(spec.id, dtype, t));
      const out: (Float32Array | undefined)[] = keys.map((k) => cache.get(k));
      const missing = texts.filter((_, i) => !out[i]);
      if (missing.length > 0) {
        const vectors = await call<Float32Array[]>({
          type: "queries",
          texts: missing,
        });
        let j = 0;
        out.forEach((v, i) => {
          if (!v) {
            out[i] = vectors[j++]!;
            cache.set(keys[i]!, out[i]!);
          }
        });
      }
      return out as Float32Array[];
    },

    async embedDocuments(texts) {
      if (texts.length === 0) return [];
      return call<Float32Array[][]>({ type: "documents", texts: [...texts] });
    },

    warmup() {
      return call<{ loadMs: number }>({ type: "warmup" });
    },

    async close() {
      closed = true;
      cache.clear();
      const err = new Error("embedder worker is closed");
      for (const p of pending.values()) p.reject(err);
      pending.clear();
      worker?.terminate();
      worker = null;
    },
  };
}
