/**
 * The knowledge server's retrieval pipeline as an eval adapter (structural
 * `RetrievalAdapter` of tests/eval/types.ts — `src/` must not import
 * `tests/`). `index()` writes the corpus through a `KnowledgeStorage` into a
 * scratch tenant/project with team visibility and drains the embed queue;
 * `search()` is the server's `searchProject`; `sessionContext()` the
 * server's session-context builder.
 *
 * Parity with tests/eval/adapters/hybrid-gte.ts: search runs without
 * freshness, and `shared` is not written (no session `core`).
 */
import type { Embedder } from "../../../retrieval/index.js";
import { newUuidV7, type ObservationCreate } from "../../protocol/index.js";
import { createEmbedQueue } from "../embed/queue.js";
import { searchProject } from "../search/pipeline.js";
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

export function createServerAdapter(o: {
  storage: KnowledgeStorage;
  embedder: Embedder;
  tenantId?: string;
}): ServerAdapter {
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
          timestamp: ob.timestamp,
          visibility: "team",
          // `shared` is left off: shared items fill session `core`, which the
          // reference leaves empty (session-independent, measures nothing).
        });
        if (r.status !== "created") {
          throw new Error(`eval index: observation ${ob.id} was ${r.status}`);
        }
        toEval.set(r.observation.id, ob.id);
      }
      const queue = createEmbedQueue({
        storage: o.storage,
        embedder: o.embedder,
      });
      while ((await queue.drainOnce()) > 0) {
        /* drain until no job is claimable */
      }
    },
    async search(query, k) {
      const r = await searchProject({
        storage: o.storage,
        embedder: o.embedder,
        ps,
        req: { query, limit: k },
        // hybrid-gte ranks without freshness; synthetic relevance is not
        // time-dependent.
        freshness: false,
      });
      return mapIds(r.results.map((x) => x.id));
    },
    async sessionContext(c, budget, opts) {
      const r = await buildServerSessionContext({
        storage: o.storage,
        embedder: o.embedder,
        ps,
        req: {
          ...c.context,
          budgetTokens: budget,
          diversify: opts.diversify,
        },
        now: c.now,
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
