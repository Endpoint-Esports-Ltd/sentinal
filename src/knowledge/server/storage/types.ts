/**
 * `KnowledgeStorage` — the server's storage contract.
 *
 * ⛔ Every method takes a scope first; there is no unscoped method (master
 * plan, "Tenant isolation"). Data methods take a `ProjectScope`, whose
 * `namespace` the route resolved from `project_assignments` and authorized
 * with `authorize()` BEFORE calling storage. Storage then enforces tenant
 * isolation and D11 visibility itself (and Postgres again through RLS):
 * a `private` observation is visible only when `author === scope.subject`,
 * whatever the caller's scopes — admins included.
 *
 * The embed queue is the only caller of the queue methods, with scopes that
 * only `embedQueueScope()` / `jobScope()` construct (grep-guarded).
 */
import type {
  Observation,
  ObservationCreate,
  ObservationIndex,
  ObservationPatch,
  StatsResponse,
} from "../../protocol/index.js";

export interface Scope {
  readonly tenantId: string;
  /** The principal's subject — becomes `author` on writes (D11). */
  readonly subject: string;
}

export interface ProjectScope extends Scope {
  readonly projectId: string;
  /** The project's assigned namespace (already authorized by the route). */
  readonly namespace: string;
}

export interface QueueScope {
  readonly kind: "embed-queue";
}

export interface JobScope {
  readonly kind: "embed-job";
  readonly tenantId: string;
  readonly projectId: string;
}

/** Only `embed/queue.ts` (and tests) may call this — grep-guarded. */
export function embedQueueScope(): QueueScope {
  return { kind: "embed-queue" };
}

/** Only `embed/queue.ts` (and tests) may call this — grep-guarded. */
export function jobScope(job: {
  tenantId: string;
  projectId: string;
}): JobScope {
  return {
    kind: "embed-job",
    tenantId: job.tenantId,
    projectId: job.projectId,
  };
}

/** Storage input: the protocol body minus the routing-only hint. */
export type CreateInput = Omit<ObservationCreate, "namespace">;

export type CreateResult =
  | {
      status: "created" | "deduped" | "replayed";
      observation: Observation;
    }
  | { status: "uid_conflict" };

/** `forbidden`: a visible row whose visibility only its author may change. */
export type MutationResult = "ok" | "not_found" | "forbidden";

export type AssignResult =
  | { status: "assigned"; namespace: string }
  | { status: "already"; namespace: string };

/** A search candidate: index fields plus what ranking needs. */
export interface Candidate extends ObservationIndex {
  qualityScore: number;
  lastUsedAt: number | null;
  useCount: number;
  invalidatedAt: number | null;
  supersededBy: number | null;
  shared: boolean;
  /** True when one of the observation's entities is in `boostKeys`. */
  entityMatch: boolean;
}

export interface CandidateQuery {
  /** Query vector, or null when vectors are unavailable (FTS only). */
  queryVector: Float32Array | null;
  /** FTS OR-terms, each `[a-z0-9]+`. */
  terms: readonly string[];
  /** Vector model key (`model|dtype|dim`). */
  modelId: string;
  /** Candidates per list. */
  limit: number;
  types?: readonly string[];
  author?: string;
  includeInvalid?: boolean;
  /** Entity keys (`file:src/a.ts`) to flag as `entityMatch`. */
  boostKeys?: readonly string[];
  /**
   * Recall canary only: bypass size routing and scan with this plan
   * (storages with a single vector path ignore it).
   */
  forcePlan?: "exact" | "hnsw";
  /**
   * Tests only: `true` tries MaxScore pruning whatever the project's size,
   * `false` never prunes (storages without pruning ignore it).
   */
  forcePrune?: boolean;
}

export interface CandidateLists {
  vector: Candidate[];
  fts: Candidate[];
  /** The vector plan the storage chose (metrics label); absent = unknown. */
  plan?: "none" | "exact" | "hnsw";
  /** Keyword-list pruning outcome (metrics); absent = not tried. */
  prune?: "hit" | "fallback";
  /**
   * `true` when the HNSW vector half came up short under a type/author
   * filter and was replaced by an exact scan of the filtered rows.
   */
  vectorFallback?: true;
}

export interface EmbedJob {
  tenantId: string;
  projectId: string;
  observationId: number;
  /** Composed embedding text (`composeEmbeddingText`). */
  text: string;
  /** When the job was (re)queued — epoch ms (queue-wait / lag metrics). */
  enqueuedAt: number;
}

export interface VectorModel {
  modelKey: string;
  dim: number;
  dtype: string;
}

export interface TimelineOptions {
  anchor?: number;
  before: number;
  after: number;
  /** Only rows by this author (Phase 4). */
  author?: string;
}

export interface KnowledgeStorage {
  /** Create the tenant row and its `default` namespace (idempotent). */
  ensureTenant(scope: Scope): Promise<void>;
  listNamespaces(scope: Scope): Promise<string[]>;
  getAssignment(scope: Scope, projectId: string): Promise<string | null>;
  getAssignments(
    scope: Scope,
    projectIds: readonly string[],
  ): Promise<Map<string, string>>;
  /** Assign an unassigned project to an EXISTING namespace; never moves. */
  assign(
    scope: Scope,
    projectId: string,
    namespace: string,
    displayName?: string,
  ): Promise<AssignResult>;

  createObservation(
    ps: ProjectScope,
    input: CreateInput,
  ): Promise<CreateResult>;
  /** A pure read: never counts as a use. */
  getObservations(
    ps: ProjectScope,
    ids: readonly number[],
  ): Promise<Observation[]>;
  /**
   * Records that the caller used these rows (search hits): use count,
   * last-used time, then D11 auto-promotion of the caller's own private
   * rows. Rows the caller cannot see are skipped; returns the rows marked
   * (duplicate ids count once).
   */
  markUsed(ps: ProjectScope, ids: readonly number[]): Promise<number>;
  updateObservation(
    ps: ProjectScope,
    id: number,
    patch: ObservationPatch,
  ): Promise<MutationResult>;
  deleteObservation(ps: ProjectScope, id: number): Promise<MutationResult>;
  timeline(
    ps: ProjectScope,
    opts: TimelineOptions,
  ): Promise<ObservationIndex[]>;
  stats(ps: ProjectScope): Promise<StatsResponse>;
  recent(ps: ProjectScope, n: number): Promise<Candidate[]>;
  /** Pinned (`shared`) items for session context. */
  core(ps: ProjectScope, n: number): Promise<Candidate[]>;
  entityHits(
    ps: ProjectScope,
    keys: readonly string[],
    n: number,
  ): Promise<Candidate[]>;
  searchCandidates(
    ps: ProjectScope,
    q: CandidateQuery,
  ): Promise<CandidateLists>;
  /** The project's generation counter (0 for an unknown project). */
  generation(ps: ProjectScope): Promise<number>;
  /** Pending embeddings among observations visible to the caller. */
  pendingEmbeddings(ps: ProjectScope): Promise<number>;
  /** Row count used for size routing. */
  rowCount(ps: ProjectScope): Promise<number>;

  claimEmbedJobs(qs: QueueScope, n: number): Promise<EmbedJob[]>;
  storeVectors(
    js: JobScope,
    observationId: number,
    vectors: readonly Float32Array[],
    model: VectorModel,
  ): Promise<void>;
  failEmbedJob(
    js: JobScope,
    observationId: number,
    error: string,
  ): Promise<void>;
  /**
   * Hand claimed-but-unprocessed jobs back (queue stop): claimable again at
   * once, and the claim's attempt is not counted.
   */
  releaseEmbedJobs(
    qs: QueueScope,
    jobs: readonly Pick<EmbedJob, "tenantId" | "observationId">[],
  ): Promise<void>;

  /** DB reachable (readiness). */
  ping(): Promise<boolean>;
  close(): Promise<void>;
}

export const MAX_EMBED_ATTEMPTS = 5;
export const EMBED_LEASE_MS = 60_000;

export function assertScope(scope: unknown): asserts scope is Scope {
  const s = scope as Partial<Scope> | undefined;
  if (!s || typeof s.tenantId !== "string" || !s.tenantId) {
    throw new Error("storage call without a tenant scope");
  }
  if (typeof s.subject !== "string" || !s.subject) {
    throw new Error("storage call without a subject scope");
  }
}

export function assertProjectScope(
  scope: unknown,
): asserts scope is ProjectScope {
  assertScope(scope);
  const s = scope as Partial<ProjectScope>;
  if (typeof s.projectId !== "string" || !s.projectId) {
    throw new Error("storage call without a project scope");
  }
}

export function assertQueueScope(scope: unknown): asserts scope is QueueScope {
  if ((scope as Partial<QueueScope> | undefined)?.kind !== "embed-queue") {
    throw new Error("queue call without an embed-queue scope");
  }
}

export function assertJobScope(scope: unknown): asserts scope is JobScope {
  const s = scope as Partial<JobScope> | undefined;
  if (s?.kind !== "embed-job" || !s.tenantId || !s.projectId) {
    throw new Error("queue call without an embed-job scope");
  }
}
