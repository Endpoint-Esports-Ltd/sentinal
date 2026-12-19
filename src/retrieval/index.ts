/**
 * Retrieval core — public API shared by the local sidecar (Phase 10) and the
 * knowledge server (Phase 2). Pure TypeScript with injected I/O: no
 * database, no transformers import (see purity.test.ts).
 */

export type * from "./types.js";
export * from "./models.js";
export { composeEmbeddingText } from "./compose.js";
export type { ComposableObservation } from "./compose.js";
export { createEmbedder, EmbedderUnavailableError } from "./embedder.js";
export type { Embedder, EmbedderOptions } from "./embedder.js";
export { createWorkerEmbedder } from "./worker-embedder.js";
export type { CreateWorkerEmbedderOptions } from "./worker-embedder.js";
export { chunkByTokens } from "./chunk.js";
export { LruCache, normalizeQueryText, queryCacheKey } from "./query-cache.js";
export {
  STOP_WORDS,
  ftsOrQuery,
  identifierTokens,
  queryTerms,
} from "./identifiers.js";
export { entityKey, extractEntities } from "./entities.js";
export type { Entity, EntityKind, EntitySource } from "./entities.js";
export { normalizePaths } from "./paths.js";
export type { NormalizePathsOptions } from "./paths.js";
export { rrf } from "./rrf.js";
export {
  KEYWORD_LED_WEIGHT,
  fusionWeights,
  isErrorLine,
  isIdentifierQuery,
  isKeywordQuery,
} from "./fusion.js";
export type { FusionWeights } from "./fusion.js";
export type { Fused, RrfOptions } from "./rrf.js";
export { FRESHNESS_DEFAULTS, applyFreshness } from "./freshness.js";
export type { FreshnessInput, FreshnessOptions } from "./freshness.js";
export { mmr } from "./mmr.js";
export type { MmrCandidate, MmrOptions } from "./mmr.js";
export {
  DEFAULT_BYTES_PER_TOKEN,
  estimateTokens,
  packToBudget,
} from "./budget.js";
export type { PackOptions, Packed, TokenOptions } from "./budget.js";
export { buildSessionContext, renderContextIndex } from "./session-context.js";
export type {
  ContextItem,
  SessionContext,
  SessionContextLists,
  SessionContextOptions,
} from "./session-context.js";
export { checkCitation, citationHash, citedText } from "./citations.js";
export type { Citation, CitationStatus, LineRange } from "./citations.js";
export {
  DEFAULT_TITLE_THRESHOLD,
  findSuperseded,
  supersedes,
  titleSimilarity,
} from "./supersession.js";
export type { SupersessionCandidate } from "./supersession.js";
