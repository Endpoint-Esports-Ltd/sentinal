/**
 * The OpenCode engine shared by the V1 hook adapter and the V2 plugin adapter.
 *
 * ⛔ Bundled into both plugin bundles: never export anything that reaches
 * the SQLite memory store (plugin bundle purity guard).
 */
export {
  createSentinalEngine,
  type EngineDeps,
  type EngineOptions,
  type SentinalEngine,
  type SessionMode,
} from "./engine.js";
export type {
  EngineHost,
  HostSession,
  LogLevel,
  SessionMessage,
  ToolCall,
  ToolFailure,
  ToolResult,
} from "./host.js";
export { debugLog, errorMessage } from "./host.js";
export type { SessionInfo } from "./lifecycle.js";
export type { IdleDecision, IdleOptions } from "./idle.js";
