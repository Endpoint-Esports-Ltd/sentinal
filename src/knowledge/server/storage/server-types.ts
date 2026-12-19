/**
 * Phase 4 storage contracts, siblings of `KnowledgeStorage` (types.ts):
 * namespace administration, specs, notifications and maintenance. Every
 * method takes a `Scope` (tenant + subject) or a `ProjectScope` first, like
 * Phase 2: there is no unscoped method. Admin authorization (`can(p,
 * "admin", ns)`) happens in the routes BEFORE these are called; storage
 * enforces tenant isolation and D11 visibility (and Postgres again via RLS).
 *
 * Every admin mutation appends an `audit_log` row in the same transaction,
 * with `scope.subject` as the actor.
 */
import type {
  MaintainRequest,
  MaintainResponse,
  PurgeRequest,
} from "../../protocol/server-admin.js";
import type {
  AliasInfo,
  AssignmentInfo,
  AuditEntry,
  NamespaceInfo,
  NamespaceRules,
} from "../../protocol/server-admin.js";
import type {
  Notification,
  NotificationCreate,
} from "../../protocol/server-notifications.js";
import type {
  Spec,
  SpecEvent,
  SpecSnapshot,
} from "../../protocol/server-specs.js";
import type { KnowledgeStorage, ProjectScope, Scope } from "./types.js";

/** Stored rules: absent threshold normalized to null. */
export type StoredRules = Required<
  Pick<NamespaceRules, "projectIds" | "origins">
> & { autoPromoteThreshold: number | null };

export type MoveResult =
  | { status: "moved" | "unchanged"; from: string }
  | { status: "not_found" | "no_namespace" };

export interface AuditQuery {
  limit: number;
  /** Namespaces whose entries the caller may read ("*" = all). */
  namespaces: "*" | ReadonlySet<string>;
}

export interface AdminStorage {
  createNamespace(scope: Scope, name: string): Promise<"created" | "exists">;
  /** `protected`: the `default` namespace is never deleted. */
  deleteNamespace(
    scope: Scope,
    name: string,
  ): Promise<"deleted" | "not_found" | "not_empty" | "protected">;
  /** Every namespace with its assigned-project count and rules. */
  namespaceInfo(scope: Scope): Promise<NamespaceInfo[]>;
  /** Rules of every namespace that has any. */
  getRules(scope: Scope): Promise<Map<string, StoredRules>>;
  setRules(
    scope: Scope,
    namespace: string,
    rules: NamespaceRules,
  ): Promise<"ok" | "not_found">;
  listAssignments(scope: Scope, namespace: string): Promise<AssignmentInfo[]>;
  /** One-row update of the assignment; bumps the project's generation. */
  moveProject(scope: Scope, projectId: string, to: string): Promise<MoveResult>;
  /**
   * One-hop alias `aliasId → canonicalId`. `conflict` when the alias id has
   * an assignment or project row, already maps elsewhere, is itself a
   * canonical, or the canonical is an alias or unassigned.
   */
  addAlias(
    scope: Scope,
    aliasId: string,
    canonicalId: string,
  ): Promise<"created" | "exists" | "conflict">;
  /** alias → canonical for the ids that are aliases. */
  resolveAliases(
    scope: Scope,
    projectIds: readonly string[],
  ): Promise<Map<string, string>>;
  listAliases(scope: Scope): Promise<AliasInfo[]>;
  listAudit(scope: Scope, q: AuditQuery): Promise<AuditEntry[]>;
}

export interface StoredSpecEvent {
  uid: string;
  type: string;
  payload: Record<string, unknown>;
  at: number;
}

/** Specs are team-visible project data (any reader of the project). */
export interface SpecStorage {
  /** `unchanged` (no write, no generation bump) when the snapshot is identical. */
  upsertSpec(
    ps: ProjectScope,
    slug: string,
    snap: SpecSnapshot,
  ): Promise<"created" | "updated" | "unchanged">;
  getSpec(ps: ProjectScope, slug: string): Promise<Spec | null>;
  listSpecs(ps: ProjectScope): Promise<Spec[]>;
  /** Idempotent by `uid` (per tenant): a replayed uid is a duplicate. */
  appendSpecEvents(
    ps: ProjectScope,
    slug: string,
    events: readonly (Omit<SpecEvent, "payload"> & {
      payload?: Record<string, unknown>;
    })[],
  ): Promise<{ inserted: number; duplicates: number }>;
  /** Newest first; `before` = strictly earlier than this epoch ms. */
  specEvents(
    ps: ProjectScope,
    slug: string,
    q: { limit: number; before?: number },
  ): Promise<StoredSpecEvent[]>;
}

export interface NotificationTarget {
  namespace: string;
  /** null = namespace-global. */
  projectId: string | null;
}

export type NotificationCreateResult =
  { id: number; status: "created" | "replayed" } | { status: "uid_conflict" };

export interface NotificationStorage {
  /**
   * Idempotent by `uid` per tenant: `replayed` returns the first id when it
   * was created for the same target; a uid used for another namespace or
   * project is `uid_conflict` (never another target's id).
   */
  createNotification(
    scope: Scope,
    target: NotificationTarget,
    n: NotificationCreate,
  ): Promise<NotificationCreateResult>;
  /**
   * The project's rows plus namespace-global rows of `ps.namespace`, newest
   * first, with `read` for `ps.subject`.
   */
  listNotifications(
    ps: ProjectScope,
    q: { unread: boolean; limit: number },
  ): Promise<Notification[]>;
  /** Namespace-global rows of `namespace` only, with `read` for the subject. */
  listNamespaceNotifications(
    scope: Scope,
    namespace: string,
    q: { unread: boolean; limit: number },
  ): Promise<Notification[]>;
  /**
   * Marks for `scope.subject` only ids in `namespaces` and, for a
   * project-restricted caller, only rows of `projects` or namespace-global
   * rows (what it can list); returns newly marked.
   */
  markRead(
    scope: Scope,
    ids: readonly number[],
    namespaces: "*" | ReadonlySet<string>,
    projects?: "*" | ReadonlySet<string>,
  ): Promise<number>;
}

export type TeamMutation = "updated" | "unchanged" | "not_found";

/**
 * D11 team behaviour. Every method acts as `ps.subject` under normal
 * visibility, except `purgePrivate`, which (Postgres: `withPurgeScope`)
 * deletes the tenant project's PRIVATE rows of any author — never team rows,
 * never content returned. The ROUTE checks admin before calling it.
 */
export interface TeamStorage {
  /** The curated flag; any reader who can see the row may set it. */
  setShared(
    ps: ProjectScope,
    id: number,
    shared: boolean,
  ): Promise<TeamMutation>;
  /** Private → team, author only (`forbidden` for a visible row of another author). */
  promote(ps: ProjectScope, id: number): Promise<TeamMutation | "forbidden">;
  /** The row's author followed by every teammate deduped into it. */
  observationAuthors(ps: ProjectScope, id: number): Promise<string[] | null>;
  /** Decay/prune touch only rows visible to the caller (team + own private). */
  maintain(ps: ProjectScope, req: MaintainRequest): Promise<MaintainResponse>;
  /** Number of private rows deleted (audit entry when > 0, count only). */
  purgePrivate(ps: ProjectScope, req: PurgeRequest): Promise<number>;
}

export type ServerStorage = KnowledgeStorage &
  AdminStorage &
  TeamStorage &
  SpecStorage &
  NotificationStorage;
