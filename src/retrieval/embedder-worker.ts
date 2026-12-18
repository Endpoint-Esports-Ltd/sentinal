/**
 * Worker entry for the embedder (see worker-embedder.ts for the main-thread
 * side). Keeps ONNX inference off the server's / sidecar's event loop.
 *
 * Protocol (structured clone):
 *   → { type: "init", options, loaderModule }   once, first message
 *   → { id, type: "queries" | "documents", texts } / { id, type: "warmup" }
 *   ← { id, ok: true, result } | { id, ok: false, error }
 * `loaderModule` is a module URL exporting `loadTransformers()`: functions
 * cannot cross the thread boundary, so the loader is named, not passed.
 */

import { createEmbedder } from "./embedder.js";
import type { Embedder, EmbedderOptions } from "./embedder.js";
import type { TransformersLoader } from "./types.js";

export type WorkerEmbedderOptions = Omit<
  EmbedderOptions,
  "loader" | "model"
> & {
  /** Model id or key (a spec object cannot be cloned with functions). */
  model?: string;
};

export type WorkerRequest =
  | { type: "init"; options: WorkerEmbedderOptions; loaderModule: string }
  | { id: number; type: "queries" | "documents"; texts: string[] }
  | { id: number; type: "warmup" };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

declare const self: {
  onmessage: ((ev: MessageEvent<WorkerRequest>) => void) | null;
  postMessage(msg: WorkerResponse): void;
};

let embedder: Promise<Embedder> | null = null;

async function init(
  options: WorkerEmbedderOptions,
  loaderModule: string,
): Promise<Embedder> {
  const mod = (await import(loaderModule)) as {
    loadTransformers?: TransformersLoader;
  };
  if (typeof mod.loadTransformers !== "function") {
    throw new Error(`${loaderModule} does not export loadTransformers()`);
  }
  // The main thread owns the query cache.
  return createEmbedder({
    ...options,
    loader: mod.loadTransformers,
    queryCacheSize: 0,
  });
}

self.onmessage = (ev) => {
  const msg = ev.data;
  if (msg.type === "init") {
    embedder = init(msg.options, msg.loaderModule);
    embedder.catch(() => {});
    return;
  }
  const { id } = msg;
  void (async () => {
    try {
      if (!embedder) throw new Error("embedder worker not initialized");
      const e = await embedder;
      const result =
        msg.type === "queries"
          ? await e.embedQueries(msg.texts)
          : msg.type === "documents"
            ? await e.embedDocuments(msg.texts)
            : await e.warmup();
      self.postMessage({ id, ok: true, result });
    } catch (err) {
      self.postMessage({
        id,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  })();
};
