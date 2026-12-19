/**
 * Per-replica rate limits (Phase 4, HA). Both are token buckets refilled
 * continuously; neither is shared between replicas (documented in HA.md —
 * the effective limit of N replicas behind a balancer is up to N×).
 *
 * - principal: `RATE_PER_MIN` requests per `(tenant, subject)` → 429 with
 *   `retry-after`.
 * - auth failures: `AUTH_FAIL_PER_MIN` failed authentications per remote
 *   address. Consulted BEFORE `authenticate`, and only for an address that
 *   already failed, so token guessing and introspection amplification are
 *   throttled while healthy clients pay one map lookup.
 *
 * A rate of 0 turns the limit off.
 */

const DEFAULT_MAX_BUCKETS = 10_000;

export interface TokenBucket {
  /** Take one token: 0 when allowed, else the seconds to wait. */
  take(key: string, now: number): number;
  /** Like `take` without consuming (0 for an unknown key). */
  peek(key: string, now: number): number;
  has(key: string): boolean;
  size(): number;
}

export function createTokenBucket(
  perMinute: number,
  maxBuckets = DEFAULT_MAX_BUCKETS,
): TokenBucket {
  const buckets = new Map<string, { tokens: number; at: number }>();
  const rate = perMinute / 60_000;
  const refill = (key: string, now: number) => {
    let b = buckets.get(key);
    if (!b) {
      // Bounded memory: a flood of new keys resets everyone (fail open).
      if (buckets.size >= maxBuckets) buckets.clear();
      b = { tokens: perMinute, at: now };
      buckets.set(key, b);
    }
    b.tokens = Math.min(perMinute, b.tokens + (now - b.at) * rate);
    b.at = now;
    return b;
  };
  const wait = (tokens: number) =>
    Math.max(1, Math.ceil((1 - tokens) / rate / 1000));
  return {
    take(key, now) {
      if (perMinute <= 0) return 0;
      const b = refill(key, now);
      if (b.tokens >= 1) {
        b.tokens -= 1;
        return 0;
      }
      return wait(b.tokens);
    },
    peek(key, now) {
      if (perMinute <= 0 || !buckets.has(key)) return 0;
      const b = refill(key, now);
      return b.tokens >= 1 ? 0 : wait(b.tokens);
    },
    has: (key) => buckets.has(key),
    size: () => buckets.size,
  };
}

export interface RateLimits {
  /** 0 when allowed, else the seconds to wait. */
  principal(tenantId: string, subject: string, now: number): number;
  /** Seconds an address must wait before it may authenticate again (0 = go). */
  authBlocked(address: string, now: number): number;
  /** Record a failed authentication from an address. */
  authFailed(address: string, now: number): void;
}

export function createRateLimits(o: {
  ratePerMin: number;
  authFailPerMin: number;
}): RateLimits {
  const principals = createTokenBucket(o.ratePerMin);
  const failures = createTokenBucket(o.authFailPerMin);
  return {
    principal: (tenantId, subject, now) =>
      principals.take(JSON.stringify([tenantId, subject]), now),
    authBlocked: (address, now) => failures.peek(address, now),
    authFailed(address, now) {
      failures.take(address, now);
    },
  };
}
