/**
 * The knowledge client's public surface and its disabled (local-mode)
 * implementation — split from `index.ts` for length (Phase 6).
 */
import type {
  CreateObservation,
  ObservationType,
  TimelineResult,
} from "../../memory/types.js";
import type { SpecMetricsResponse, StatsResponse } from "../protocol/index.js";
import type {
  RouteCtx,
  RoutedObservation,
  ServerHandle,
  WriteResult,
} from "./backend.js";
import type {
  ContextInput,
  RoutedSearchResult,
  SearchOptions,
} from "./backend-read.js";
import type { ShareResult, WriteOptions } from "./backend-team.js";
import type { ClientConfig } from "./config.js";
import type { DeadLetterStore } from "./dead-letter.js";
import type { AssociationCache } from "./associations.js";
import type { OutboxStore } from "./outbox.js";
import type { Resolution } from "./resolve.js";
import type { BackfillCounts } from "./push.js";
import type { FlushResult } from "./drain.js";
import type { LocalPatch } from "./payload.js";

export interface KnowledgeClient {
  enabled: boolean;
  /** A server is configured: no local vector model at boot (lazy for local projects). */
  thin: boolean;
  config: ClientConfig;
  routeFor(projectKey: string, workspace?: string): Promise<RouteCtx | null>;
  /** True for ids the client answers for (handles). */
  owns(id: number): boolean;
  addObservation(
    r: RouteCtx,
    input: CreateObservation,
    opts?: WriteOptions,
  ): Promise<WriteResult>;
  search(
    r: RouteCtx,
    query: string,
    opts?: SearchOptions,
  ): Promise<RoutedSearchResult[]>;
  context(
    r: RouteCtx,
    input: ContextInput,
  ): Promise<{ markdown: string; hasMemory: boolean }>;
  timeline(
    anchor: number,
    depth: number,
    opts?: { author?: string },
  ): Promise<TimelineResult | null>;
  /** Share (promoting a private row first) a routed observation (D11). */
  share(
    id: number,
    opts?: { shared?: boolean; promoteOnly?: boolean },
  ): Promise<ShareResult>;
  stats(r: RouteCtx): Promise<StatsResponse | null>;
  /** Server spec metrics for a routed project (Phase 6), else null. */
  specMetrics(
    projectKey: string,
    slug: string,
  ): Promise<SpecMetricsResponse | null>;
  get(ids: readonly number[]): Promise<RoutedObservation[]>;
  update(
    id: number,
    patch: LocalPatch & { type?: ObservationType },
  ): Promise<RoutedObservation | null>;
  delete(id: number): Promise<boolean>;
  pending(): number;
  /** Queued writes held back by the drain-time re-check (Phase 6). */
  deadLetters(): DeadLetterStore | null;
  /** Internals for the operator CLI (`sentinal knowledge`); null when disabled. */
  operator(): OperatorApi | null;
  drain(): Promise<{ sent: number; remaining: number }>;
  flushAll(timeoutMs: number): Promise<FlushResult>;
  prefetch(projectKey: string, workspace?: string): Promise<void>;
  /** Mirror the project's server notifications (Phase 6; memoized 60 s). */
  syncNotifications(
    projectKey: string,
    opts?: { timeoutMs?: number },
  ): Promise<void>;
  start(opts?: { intervalMs?: number }): void;
  stop(): void;
  /** Settles background work (revalidations, drains). Tests and shutdown. */
  idle(): Promise<void>;
}

export interface OperatorApi {
  resolve(projectKey: string): Promise<Resolution | null>;
  forget(projectKey?: string): void;
  server(name: string): ServerHandle | null;
  associations: AssociationCache;
  writableFor(projectKey: string): string[];
  outbox: OutboxStore;
  /** `knowledge push`: enqueue every never-remote row of the project. */
  backfill(
    projectKey: string,
    r: RouteCtx,
    opts?: { dryRun?: boolean },
  ): BackfillCounts;
  /** One spec pass for the project. */
  specs(projectKey: string): Promise<{ synced: number; pending: number }>;
}

const nothing = async () => ({ sent: 0, remaining: 0, deadLettered: 0 });

export function disabledClient(config: ClientConfig): KnowledgeClient {
  return {
    enabled: false,
    thin: false,
    config,
    routeFor: async () => null,
    owns: () => false,
    addObservation: () =>
      Promise.reject(new Error("knowledge client disabled")),
    search: async () => [],
    context: async () => ({ markdown: "", hasMemory: false }),
    timeline: async () => null,
    share: async () => ({ status: "local" }),
    stats: async () => null,
    specMetrics: async () => null,
    get: async () => [],
    update: async () => null,
    delete: async () => false,
    pending: () => 0,
    deadLetters: () => null,
    operator: () => null,
    drain: nothing,
    flushAll: nothing,
    prefetch: async () => {},
    syncNotifications: async () => {},
    start: () => {},
    stop: () => {},
    idle: async () => {},
  };
}
