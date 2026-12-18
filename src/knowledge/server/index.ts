/**
 * The knowledge server's public surface (Phase 2). Test support
 * (`testing/*`) is deliberately not exported.
 */
export { createApp } from "./app.js";
export type { App, AppConfig, AppDeps, AppLog, Readiness } from "./app.js";
export {
  createServerEmbedder,
  yieldingTransformers,
} from "./embed/provider.js";
export type { ServerEmbedderConfig } from "./embed/provider.js";
export {
  createEmbedQueue,
  EMBED_BATCH_SIZE,
  EMBED_POLL_MS,
} from "./embed/queue.js";
export type { EmbedQueue, EmbedQueueOptions } from "./embed/queue.js";
export {
  searchProject,
  rankCandidates,
  searchTerms,
} from "./search/pipeline.js";
export { buildServerSessionContext, sessionEtag } from "./session-context.js";
export { createMemoryStorage } from "./storage/memory.js";
export type * from "./storage/types.js";
export { createPgStorage } from "./storage/pg/storage.js";
export type { PgStorageOptions } from "./storage/pg/storage.js";
export {
  LATEST_VERSION,
  checkAppRole,
  migrationStatus,
  runMigrations,
} from "./storage/pg/migrate.js";
