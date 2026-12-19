/**
 * Transaction scoping for every Postgres storage call (master plan,
 * "Tenant isolation"): each call runs inside `sql.begin`, and the tenant and
 * subject are set with `set_config(…, true)` — the function form of
 * `SET LOCAL`, which only lasts for the transaction. RLS denies everything
 * when they are unset.
 *
 * `withEmbedScope` is the ONLY place that sets `sentinal.role = 'embed'`
 * (grep-guarded), which relaxes D11 private visibility for SELECT so the
 * embed queue can read private rows of the job's tenant — never another
 * tenant's, never for updating or deleting observations.
 *
 * `withPurgeScope` is the ONLY place that sets `sentinal.role = 'purge'`
 * (grep-guarded; only storage/pg/purge.ts may call it), which lets the
 * tenant's PRIVATE observations be selected and deleted for the D11
 * compliance purge (schema-v2.ts policies).
 *
 * Bun.SQL 1.3.10 facts (Phase 2 spike): bigint comes back as a string,
 * timestamptz as a Date, and JS arrays must be bound with an explicit
 * element type — always through `pgArray`.
 */
import type { SQL, SQLArrayParameter, TransactionSQL } from "bun";
import type { JobScope, Scope } from "../types.js";

export type Tx = TransactionSQL;
export type PgArrayType = "TEXT" | "BIGINT" | "INTEGER";

/** The one way to bind a JS array (bare arrays fail; untyped ones mis-quote). */
export function pgArray(
  sql: SQL,
  values: readonly (string | number)[],
  type: PgArrayType,
): SQLArrayParameter {
  return sql.array([...values], type);
}

export async function withScope<T>(
  sql: SQL,
  scope: Scope,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('sentinal.tenant', ${scope.tenantId}, true), set_config('sentinal.subject', ${scope.subject}, true)`;
    return fn(tx);
  }) as Promise<T>;
}

/** Subject used by the embed queue (never a real principal: OIDC subjects are opaque ids, tokens are `token:…`). */
export const EMBED_SUBJECT = "__embed__";

export async function withEmbedScope<T>(
  sql: SQL,
  scope: JobScope,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('sentinal.tenant', ${scope.tenantId}, true), set_config('sentinal.subject', ${EMBED_SUBJECT}, true), set_config('sentinal.role', 'embed', true)`;
    return fn(tx);
  }) as Promise<T>;
}

export async function withPurgeScope<T>(
  sql: SQL,
  scope: Scope,
  fn: (tx: Tx) => Promise<T>,
): Promise<T> {
  return sql.begin(async (tx) => {
    await tx`SELECT set_config('sentinal.tenant', ${scope.tenantId}, true), set_config('sentinal.subject', ${scope.subject}, true), set_config('sentinal.role', 'purge', true)`;
    return fn(tx);
  }) as Promise<T>;
}

/** A bigint column (returned as a string) as a JS number. */
export function num(v: unknown): number {
  return typeof v === "number" ? v : Number(v);
}

/** A timestamptz column (Date or null) as epoch ms. */
export function ms(v: unknown): number | null {
  if (v === null || v === undefined) return null;
  return v instanceof Date ? v.getTime() : new Date(String(v)).getTime();
}

/** Epoch ms (or null) as a Date parameter. */
export function date(v: number | null | undefined): Date | null {
  return v === null || v === undefined ? null : new Date(v);
}

/** A halfvec/vector text literal. */
export function vectorLiteral(v: Float32Array): string {
  return `[${Array.from(v).join(",")}]`;
}
