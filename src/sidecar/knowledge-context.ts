/**
 * The sidecar's knowledge client (Phase 5 of the distributed knowledge
 * server plan): one `KnowledgeClient` per `SidecarContext`, kept in a
 * WeakMap so `SidecarContext` does not change shape.
 *
 * - `attachKnowledge(ctx)` reads the user's configuration. Without a server
 *   it attaches nothing and does no I/O: every route keeps its local path.
 * - `knowledgeFor(ctx, project)` → the route of a routed project, else
 *   `null` (the caller takes the local path). Never throws.
 * - Thin mode (`SENTINAL_KNOWLEDGE_MODE=remote`): local vectors are not
 *   started at boot, only on the first request for a project that stays
 *   local.
 * - Flushes are bounded and never block a caller: session end ≤ 3 s in the
 *   background, shutdown ≤ 5 s before the store closes; what remains queued
 *   is logged and sent on the next start.
 */
import { canonicalProjectKey } from "./project-key.js";
import type { SidecarContext } from "./server.js";
import { startBackgroundVectorInit } from "./vector-init.js";
import { logSidecar } from "../utils/file-log.js";
import {
  createKnowledgeClient,
  type KnowledgeClient,
  type KnowledgeClientDeps,
  type RouteCtx,
} from "../knowledge/client/index.js";

export interface AttachOptions extends Partial<
  Pick<
    KnowledgeClientDeps,
    | "env"
    | "fetch"
    | "now"
    | "sleep"
    | "homedir"
    | "readFile"
    | "portableId"
    | "launchProject"
  >
> {
  /** Whether local vector search would start at boot (thin mode defers it). */
  vectorEnabled?: boolean;
  /** Test seam: what a deferred vector init runs. */
  startVectorInit?: (ctx: SidecarContext) => void;
  drainIntervalMs?: number;
  /** Warm the launch project's context at boot (default true). */
  prefetch?: boolean;
}

interface Attached {
  client: KnowledgeClient;
  deferredVectors: boolean;
  startVectorInit: (ctx: SidecarContext) => void;
}

const attached = new WeakMap<SidecarContext, Attached>();

export const SESSION_END_FLUSH_MS = 3000;
export const SHUTDOWN_FLUSH_MS = 5000;

function launchProjectKey(): string | null {
  try {
    return canonicalProjectKey(process.cwd());
  } catch {
    return null;
  }
}

/** Attach the knowledge client. `thin`: defer local vector init. */
export function attachKnowledge(
  ctx: SidecarContext,
  opts: AttachOptions = {},
): { enabled: boolean; thin: boolean } {
  detachKnowledge(ctx);
  const launchProject =
    opts.launchProject !== undefined ? opts.launchProject : launchProjectKey();
  let client: KnowledgeClient;
  try {
    client = createKnowledgeClient({
      store: ctx.store,
      service: ctx.service,
      env: opts.env ?? process.env,
      fetch: opts.fetch,
      now: opts.now,
      sleep: opts.sleep,
      homedir: opts.homedir,
      readFile: opts.readFile,
      portableId: opts.portableId,
      launchProject,
      notify: (n) => {
        try {
          ctx.store.insertNotification({
            type: "warning",
            title: n.title,
            message: n.message,
            source: n.source,
            projectPath: n.projectPath,
          });
        } catch {
          /* a notification must never break a request */
        }
      },
    });
  } catch (e) {
    logSidecar(
      `knowledge: client disabled (${e instanceof Error ? e.message : String(e)})`,
    );
    return { enabled: false, thin: false };
  }
  for (const err of client.config.errors) logSidecar(`knowledge: ${err}`);
  if (!client.enabled) return { enabled: false, thin: false };

  attached.set(ctx, {
    client,
    deferredVectors: client.thin && opts.vectorEnabled === true,
    startVectorInit:
      opts.startVectorInit ?? ((c) => startBackgroundVectorInit(c, true)),
  });
  client.start({ intervalMs: opts.drainIntervalMs });
  if (opts.prefetch !== false && launchProject) {
    void client.prefetch(launchProject).catch(() => {});
  }
  return { enabled: true, thin: client.thin };
}

export function detachKnowledge(ctx: SidecarContext): void {
  const a = attached.get(ctx);
  if (!a) return;
  a.client.stop();
  attached.delete(ctx);
}

export function knowledgeClient(ctx: SidecarContext): KnowledgeClient | null {
  return attached.get(ctx)?.client ?? null;
}

/** The route of a routed project, else null (local path). Never throws. */
export async function knowledgeFor(
  ctx: SidecarContext,
  projectKey: string,
  workspace?: string,
): Promise<RouteCtx | null> {
  const a = attached.get(ctx);
  if (!a) return null;
  let route: RouteCtx | null;
  try {
    route = await a.client.routeFor(projectKey, workspace);
  } catch {
    route = null;
  }
  if (!route && a.deferredVectors) {
    a.deferredVectors = false;
    try {
      a.startVectorInit(ctx);
    } catch {
      /* vector search stays unavailable; FTS still answers */
    }
  }
  return route;
}

/** Flush the outbox within `timeoutMs` and log what remains. */
export async function flushKnowledge(
  ctx: SidecarContext,
  timeoutMs: number,
  reason: string,
): Promise<{ sent: number; remaining: number }> {
  const client = knowledgeClient(ctx);
  if (!client || client.pending() === 0) return { sent: 0, remaining: 0 };
  try {
    const r = await client.flushAll(timeoutMs);
    if (r.remaining > 0) {
      logSidecar(
        `knowledge: ${reason} flush sent ${r.sent}, ${r.remaining} still queued (sent on the next drain)`,
      );
    }
    return r;
  } catch (e) {
    logSidecar(
      `knowledge: ${reason} flush failed (${e instanceof Error ? e.message : String(e)})`,
    );
    return { sent: 0, remaining: client.pending() };
  }
}

const sessionFlushes = new WeakMap<SidecarContext, Promise<unknown>>();

/** Background flush at session end (≤ 3 s); never delays the response. */
export function flushOnSessionEnd(ctx: SidecarContext): void {
  if (!knowledgeClient(ctx)) return;
  const p = flushKnowledge(ctx, SESSION_END_FLUSH_MS, "session-end");
  sessionFlushes.set(ctx, p);
}

/** Flush (≤ `timeoutMs`), then `stop()` — always called, exactly once. */
export async function flushBeforeStop(
  ctx: SidecarContext,
  stop: () => void,
  timeoutMs = SHUTDOWN_FLUSH_MS,
): Promise<void> {
  try {
    await flushKnowledge(ctx, timeoutMs, "shutdown");
    detachKnowledge(ctx);
  } finally {
    stop();
  }
}

/** Settle background knowledge work (tests, shutdown). */
export async function knowledgeIdle(ctx: SidecarContext): Promise<void> {
  await sessionFlushes.get(ctx);
  await knowledgeClient(ctx)?.idle();
}
