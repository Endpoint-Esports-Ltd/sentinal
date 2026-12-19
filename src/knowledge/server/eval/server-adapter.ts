/**
 * The knowledge server's retrieval pipeline as an eval adapter (structural
 * `RetrievalAdapter` of tests/eval/types.ts — `src/` must not import
 * `tests/`). `index()` writes the corpus through a `KnowledgeStorage` into a
 * scratch tenant/project with team visibility and drains the embed queue;
 * `search()` is the server's `searchProject`; `sessionContext()` the
 * server's session-context builder.
 *
 * Production ranking (Phase 4): freshness on (the tie-breaker profile) and
 * timestamps shifted so the newest row is one day old — exactly like
 * tests/eval/adapters/local-sidecar.ts, the parity target. `shared` is not
 * written (no session `core`). `freshness: false` / `entityMode` are eval
 * knobs for A/B runs.
 *
 * Session cases are REPLAYED at their own time, like local-sidecar's
 * `buildRestoreLists({before: now})`: `asOf` hides rows newer than the
 * session from `recent`, `entityHits` and the hybrid search. In production
 * the server always runs at the real now, where the cut is a no-op, so it
 * lives here rather than in the server.
 */
import type { Embedder } from "../../../retrieval/index.js";
import { newUuidV7, type ObservationCreate } from "../../protocol/index.js";
import { createEmbedQueue } from "../embed/queue.js";
import {
  searchProject,
  searchTerms,
  type EntityMode,
} from "../search/pipeline.js";
import { buildServerSessionContext } from "../session-context.js";
import type { KnowledgeStorage, ProjectScope } from "../storage/types.js";

type EvalId = number | string;

export interface EvalObservationLike {
  id: EvalId;
  type: string;
  title: string;
  content: string;
  filePaths: string[];
  tags: string[];
  timestamp: number;
  shared?: boolean;
}

export interface SessionCaseLike {
  sid?: string;
  rel?: Record<string, number>;
  now: number;
  context: {
    branch: string;
    plan?: string;
    task?: string;
    changedFiles: string[];
    lastPrompt?: string;
  };
}

export interface ServerAdapter {
  name: string;
  index(observations: readonly EvalObservationLike[]): Promise<void>;
  search(query: string, k: number): Promise<EvalId[]>;
  sessionContext?(
    c: SessionCaseLike,
    budget: number,
    opts: { diversify: boolean },
  ): Promise<{ ids: EvalId[]; tokens: number }>;
  close?(): Promise<void>;
}

export const EVAL_PROJECT_ID = "pid1_" + "e".repeat(64);

const DAY = 86_400_000;
/** Fetch everything, then cut: the eval corpora are a few thousand rows. */
const ALL = 1_000_000;

/** `storage` as of `before`: session lists only see rows up to that time. */
export function asOf(
  storage: KnowledgeStorage,
  before: number,
): KnowledgeStorage {
  const keep = <T extends { timestamp: number }>(rows: T[], n: number) =>
    rows.filter((r) => r.timestamp <= before).slice(0, n);
  return {
    ...storage,
    recent: async (ps, n) => keep(await storage.recent(ps, ALL), n),
    core: async (ps, n) => keep(await storage.core(ps, ALL), n),
    entityHits: async (ps, keys, n) =>
      keep(await storage.entityHits(ps, keys, ALL), n),
    async searchCandidates(ps, q) {
      const c = await storage.searchCandidates(ps, { ...q, limit: ALL });
      return {
        ...c,
        vector: keep(c.vector, q.limit),
        fts: keep(c.fts, q.limit),
      };
    },
  };
}

export function createServerAdapter(o: {
  storage: KnowledgeStorage;
  embedder: Embedder;
  tenantId?: string;
  freshness?: boolean;
  entityMode?: EntityMode;
  /** Diagnostics: rank by the storage's keyword list alone (no embedding). */
  component?: "fts";
}): ServerAdapter {
  let shift = 0;
  const tenantId =
    o.tenantId ?? `eval_${Math.random().toString(36).slice(2, 10)}`;
  const ps: ProjectScope = {
    tenantId,
    subject: "eval",
    projectId: EVAL_PROJECT_ID,
    namespace: "default",
  };
  const toEval = new Map<number, EvalId>();
  const mapIds = (ids: readonly number[]) =>
    ids.flatMap((id) => (toEval.has(id) ? [toEval.get(id)!] : []));

  return {
    name: "server",
    async index(observations) {
      await o.storage.ensureTenant(ps);
      await o.storage.assign(ps, ps.projectId, "default");
      if (observations.length > 0) {
        const newest = Math.max(...observations.map((x) => x.timestamp));
        shift = Date.now() - DAY - newest;
      }
      for (const ob of observations) {
        const r = await o.storage.createObservation(ps, {
          uid: newUuidV7(),
          sessionId: "eval",
          type: ob.type as ObservationCreate["type"],
          title: ob.title,
          content: ob.content,
          filePaths: ob.filePaths,
          tags: ob.tags,
          metadata: {},
          timestamp: ob.timestamp + shift,
          visibility: "team",
          // `shared` is left off: shared items fill session `core`, which the
          // reference leaves empty (session-independent, measures nothing).
        });
        if (r.status !== "created") {
          throw new Error(`eval index: observation ${ob.id} was ${r.status}`);
        }
        toEval.set(r.observation.id, ob.id);
      }
      if (o.component === "fts") return;
      const queue = createEmbedQueue({
        storage: o.storage,
        embedder: o.embedder,
      });
      while ((await queue.drainOnce()) > 0) {
        /* drain until no job is claimable */
      }
    },
    async search(query, k) {
      if (o.component === "fts") {
        const c = await o.storage.searchCandidates(ps, {
          queryVector: null,
          terms: searchTerms(query),
          modelId: o.embedder.modelKey,
          limit: k,
        });
        return mapIds(c.fts.map((x) => x.id));
      }
      const r = await searchProject({
        storage: o.storage,
        embedder: o.embedder,
        ps,
        req: { query, limit: k },
        freshness: o.freshness,
        entityMode: o.entityMode,
      });
      return mapIds(r.results.map((x) => x.id));
    },
    async sessionContext(c, budget, opts) {
      const r = await buildServerSessionContext({
        storage: asOf(o.storage, c.now + shift),
        embedder: o.embedder,
        ps,
        req: {
          ...c.context,
          budgetTokens: budget,
          diversify: opts.diversify,
        },
        now: c.now + shift,
      });
      return {
        ids: mapIds(r.items.map((i) => i.id)),
        tokens: r.usedTokens ?? 0,
      };
    },
    async close() {
      await o.embedder.close();
    },
  };
}
