/**
 * The server's embedder: the shared `createEmbedder` (src/retrieval), run
 * in-process on the main thread (Phase 2 spike: the Worker variant panics
 * Bun on exit and hangs on close in the compiled binary).
 *
 * Approval condition 2: inference is synchronous CPU work, so the loader
 * wraps the transformers module — every inference call first awaits
 * `Bun.sleep(0)`, which lets queued HTTP requests run between chunks of a
 * document (a document has at most 4 chunks, ~35 ms each).
 */
import { resolveTransformersV3 } from "../../../memory/native-deps.js";
import {
  createEmbedder,
  type Embedder,
  type TransformersLoader,
  type TransformersV3Module,
} from "../../../retrieval/index.js";

export interface ServerEmbedderConfig {
  /** Model download cache. */
  cacheDir?: string;
  /** Baked model directory (server image). */
  localModelPath?: string;
  /** Never download models. */
  offline?: boolean;
  /**
   * onnxruntime intra-op threads (`EMBED_THREADS`). Default 1, so a
   * `--role all` replica keeps cores for HTTP; 0 = the runtime default
   * (all physical cores) — for `--role embed` replicas.
   */
  threads?: number;
  /** Override the module loader (tests). */
  loader?: TransformersLoader;
}

type Callable = (...args: unknown[]) => Promise<unknown>;

/** Wrap a transformers module so every inference yields to the event loop first. */
export function yieldingTransformers(
  mod: TransformersV3Module,
): TransformersV3Module {
  return {
    get env() {
      return mod.env;
    },
    async pipeline(task, model, options) {
      const inner = (await mod.pipeline(task, model, options)) as Callable & {
        tokenizer?: unknown;
        dispose?: () => Promise<void> | void;
      };
      const wrapped = async (...args: unknown[]) => {
        await Bun.sleep(0);
        return inner(...args);
      };
      return Object.assign(wrapped, {
        tokenizer: inner.tokenizer,
        dispose: inner.dispose ? () => inner.dispose!() : undefined,
      });
    },
  };
}

export function createServerEmbedder(cfg: ServerEmbedderConfig): Embedder {
  const errors: string[] = [];
  const base: TransformersLoader =
    cfg.loader ?? (() => resolveTransformersV3({ errors }));
  return createEmbedder({
    loader: async () => {
      const mod = await base();
      return mod ? yieldingTransformers(mod) : null;
    },
    loaderErrors: errors,
    cacheDir: cfg.cacheDir,
    localModelPath: cfg.localModelPath,
    allowRemoteModels: !cfg.offline,
    intraOpNumThreads: cfg.threads ?? 1,
  });
}
