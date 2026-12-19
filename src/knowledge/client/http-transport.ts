/**
 * Transport for one knowledge-server route (Phase 5): request plumbing under
 * the typed endpoints in `http.ts`.
 *
 * - Bearer re-read per request (a rotated token file or a fresh login takes
 *   effect without a restart).
 * - Per-call timeout (default 5 s), retry with full-jitter backoff on network
 *   errors, timeouts and 429/502/503/504 (default 2 retries). Every call is
 *   safe to retry: writes carry the client uid (the server's idempotency key).
 * - Route health: a network failure or 5xx marks the route down for a backoff
 *   window (1 s doubling to 60 s); requests then fail fast without touching
 *   the network unless `force` (the drainer's probe). The first success after
 *   a failure fires `onReconnect`.
 * - `Accept-Encoding: gzip`; `keepalive` connections.
 * - Phase 4 codes (Phase 6): `WRITE_TIMEOUT` (503) is retried like any 503
 *   with the identical body — the same uid, so a write that did commit
 *   replays; `NOT_CAUGHT_UP` is retried at least once (even with
 *   `retries: 0`) and never marks the route down; `MODEL_NOT_READY` is
 *   transient but neither retried at once nor marks the route down.
 * - Read-your-writes: the highest `x-sentinal-lsn` seen is sent back as
 *   `x-sentinal-min-lsn` on project-scoped reads (`read: true`).
 *
 * ⛔ Error messages are redacted; the bearer never appears in one.
 */
import { z } from "zod";
import { redactSecrets } from "../auth/index.js";
import {
  LSN_HEADER,
  MIN_LSN_HEADER,
  NamespaceSchema,
  ServerErrorBodySchema,
  type ServerErrorCode,
} from "../protocol/index.js";
import { LsnTracker } from "./lsn.js";

const ErrorBody = ServerErrorBodySchema.extend({
  writableNamespaces: z.array(NamespaceSchema).optional(),
});

export type FetchFn = (
  input: string | URL | Request,
  init?: RequestInit,
) => Promise<Response>;

export type HttpErrorCode =
  | ServerErrorCode
  | "NETWORK"
  | "TIMEOUT"
  | "INCOMPATIBLE"
  | "BAD_RESPONSE"
  | "HTTP";

export class KnowledgeHttpError extends Error {
  constructor(
    readonly code: HttpErrorCode,
    readonly status: number,
    message: string,
    readonly writableNamespaces?: string[],
  ) {
    super(redactSecrets(message));
    this.name = "KnowledgeHttpError";
  }

  /** Worth retrying later (outbox), as opposed to a request the server refused. */
  get transient(): boolean {
    return (
      this.code === "NETWORK" ||
      this.code === "TIMEOUT" ||
      this.status === 408 ||
      this.status === 429 ||
      this.status >= 500
    );
  }
}

export interface HttpDeps {
  fetch?: FetchFn;
  now?: () => number;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  defaultTimeoutMs?: number;
}

export interface CallOptions {
  timeoutMs?: number;
  retries?: number;
  /** Ignore the route's down window (drainer probe). */
  force?: boolean;
}

export interface RouteRef {
  name: string;
  url: string;
}

/** Endpoint-layer options: `read` sends `x-sentinal-min-lsn`. */
export type InternalOptions = CallOptions & {
  skipCompat?: boolean;
  read?: boolean;
};

const RETRY_STATUS = new Set([429, 502, 503, 504]);
const MAX_DOWN_MS = 60_000;

export abstract class RouteTransport {
  private readonly f: FetchFn;
  protected readonly now: () => number;
  private readonly random: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly timeoutMs: number;
  private downUntil = 0;
  private downMs = 0;
  private failed = false;
  private readonly reconnectCbs: Array<() => void> = [];
  /** Highest commit LSN seen on this route (read-your-writes). */
  readonly lsn = new LsnTracker();

  constructor(
    readonly route: RouteRef,
    private readonly bearer: () => string | null,
    deps: HttpDeps = {},
  ) {
    this.f = deps.fetch ?? ((i, init) => fetch(i, init));
    this.now = deps.now ?? Date.now;
    this.random = deps.random ?? Math.random;
    this.sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.timeoutMs = deps.defaultTimeoutMs ?? 5000;
  }

  /** Implemented by the endpoint layer (`/v1/meta`). */
  abstract ensureCompatible(o?: CallOptions): Promise<unknown>;

  isDown(): boolean {
    return this.now() < this.downUntil;
  }

  onReconnect(cb: () => void): void {
    this.reconnectCbs.push(cb);
  }

  protected async call<T>(
    method: string,
    path: string,
    body: unknown,
    schema: z.ZodType<T> | null,
    o: InternalOptions = {},
  ): Promise<T> {
    const res = await this.raw(method, path, body, o);
    if (schema === null) return undefined as T;
    return this.parse(res, schema);
  }

  protected async parse<T>(res: Response, schema: z.ZodType<T>): Promise<T> {
    let json: unknown;
    try {
      json = await res.json();
    } catch {
      throw new KnowledgeHttpError(
        "BAD_RESPONSE",
        res.status,
        `${this.route.name}: response is not JSON`,
      );
    }
    const r = schema.safeParse(json);
    if (!r.success) {
      throw new KnowledgeHttpError(
        "BAD_RESPONSE",
        res.status,
        `${this.route.name}: unexpected response shape`,
      );
    }
    return r.data;
  }

  protected async raw(
    method: string,
    path: string,
    body: unknown,
    o: InternalOptions = {},
    extra?: Record<string, string>,
  ): Promise<Response> {
    if (!o.force && this.isDown()) {
      throw new KnowledgeHttpError(
        "NETWORK",
        0,
        `${this.route.name}: server unreachable (retrying later)`,
      );
    }
    if (!o.skipCompat) await this.ensureCompatible({ force: o.force });
    const retries = o.retries ?? 2;
    const minLsn = o.read ? this.lsn.min() : null;
    const headers = minLsn ? { ...extra, [MIN_LSN_HEADER]: minLsn } : extra;
    let notCaughtUp = 0;
    for (let attempt = 0; ; attempt++) {
      try {
        const res = await this.once(method, path, body, o, headers);
        this.lsn.see(res.headers.get(LSN_HEADER));
        if (res.ok || res.status === 304) {
          this.markUp();
          return res;
        }
        const err = await this.toError(res);
        if (err.code === "NOT_CAUGHT_UP") {
          // A standby behind our last write: never a route failure.
          if (notCaughtUp++ < Math.max(1, retries)) {
            await this.backoff(notCaughtUp - 1);
            continue;
          }
          throw err;
        }
        if (err.code === "MODEL_NOT_READY") throw err;
        if (RETRY_STATUS.has(res.status) && attempt < retries) {
          await this.backoff(attempt);
          continue;
        }
        if (res.status >= 500) this.markDown();
        else this.markUp();
        throw err;
      } catch (err) {
        if (err instanceof KnowledgeHttpError && err.status > 0) throw err;
        const e =
          err instanceof KnowledgeHttpError
            ? err
            : new KnowledgeHttpError(
                "NETWORK",
                0,
                `${this.route.name}: ${err instanceof Error ? err.message : String(err)}`,
              );
        if (attempt < retries) {
          await this.backoff(attempt);
          continue;
        }
        this.markDown();
        throw e;
      }
    }
  }

  private async once(
    method: string,
    path: string,
    body: unknown,
    o: CallOptions,
    extra?: Record<string, string>,
  ): Promise<Response> {
    const headers: Record<string, string> = {
      accept: "application/json",
      "accept-encoding": "gzip",
      ...extra,
    };
    const token = this.bearer();
    if (token) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const ctrl = new AbortController();
    const ms = o.timeoutMs ?? this.timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        ctrl.abort();
        reject(
          new KnowledgeHttpError(
            "TIMEOUT",
            0,
            `${this.route.name}: ${method} ${path.split("?")[0]} timed out after ${ms} ms`,
          ),
        );
      }, ms);
    });
    try {
      return await Promise.race([
        this.f(`${this.route.url}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: ctrl.signal,
          keepalive: true,
        }),
        timeout,
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  private async toError(res: Response): Promise<KnowledgeHttpError> {
    let parsed: z.infer<typeof ErrorBody> | null = null;
    try {
      const r = ErrorBody.safeParse(await res.json());
      if (r.success) parsed = r.data;
    } catch {
      /* not JSON */
    }
    return new KnowledgeHttpError(
      parsed?.error ?? "HTTP",
      res.status,
      `${this.route.name}: HTTP ${res.status}${parsed ? ` ${parsed.error}` : ""}${parsed?.detail ? ` (${parsed.detail})` : ""}`,
      parsed?.writableNamespaces,
    );
  }

  private backoff(attempt: number): Promise<void> {
    const cap = 200 * 2 ** attempt;
    return this.sleep(Math.round(cap / 2 + (this.random() * cap) / 2));
  }

  private markDown(): void {
    this.failed = true;
    this.downMs = Math.min(MAX_DOWN_MS, this.downMs ? this.downMs * 2 : 1000);
    this.downUntil = this.now() + this.downMs;
  }

  private markUp(): void {
    this.downUntil = 0;
    this.downMs = 0;
    if (!this.failed) return;
    this.failed = false;
    for (const cb of this.reconnectCbs) {
      try {
        cb();
      } catch {
        /* a reconnect listener must not break the request */
      }
    }
  }
}
