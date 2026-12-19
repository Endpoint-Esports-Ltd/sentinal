/**
 * Server-side session-start context: `core` + `recent` + `hybrid` (search on
 * the git-derived query) + `entityHits` (changed files), packed by the
 * shared `buildSessionContext` — the same recipe as the eval's
 * `tests/eval/adapters/session.ts` (a parity test pins `contextQuery`).
 *
 * The ETag is weak and hashes everything the body depends on besides the
 * data generation: subject, request inputs, config, `degraded` and the
 * caller-visible pending-embedding count, so a degraded or pre-embedding
 * body is never 304'd once vectors arrive. The UTC day bounds decay drift.
 */
import { createHash } from "node:crypto";
import {
  buildSessionContext,
  type ContextItem,
  type Embedder,
} from "../../retrieval/index.js";
import type {
  ContextResponse,
  ObservationIndex,
  SessionContextRequest,
} from "../protocol/index.js";
import { boostKeysFor, searchProject } from "./search/pipeline.js";
import type {
  Candidate,
  KnowledgeStorage,
  ProjectScope,
} from "./storage/types.js";

export const CORE_N = 10;
export const RECENT_N = 10;
export const HYBRID_N = 20;
export const ENTITY_N = 20;

export interface ContextInputs {
  branch?: string;
  plan?: string;
  task?: string;
  lastPrompt?: string;
  changedFiles: readonly string[];
}

/** The eval's `contextQuery` (tests/eval/adapters/session.ts), verbatim. */
export function contextQuery(c: ContextInputs): string {
  return [
    (c.branch ?? "").replace(/[/_-]+/g, " ").trim(),
    c.plan,
    c.task,
    c.lastPrompt,
    ...c.changedFiles,
  ]
    .filter(Boolean)
    .join(" ");
}

export interface EtagInput {
  generation: number;
  subject: string;
  inputs: unknown;
  cfg: { exactMax: number; model: string };
  degraded: boolean;
  pendingEmbeddings: number;
  now: number;
}

export function sessionEtag(e: EtagInput): string {
  const hash = createHash("sha256")
    .update(
      JSON.stringify({
        subject: e.subject,
        inputs: e.inputs,
        cfg: e.cfg,
        degraded: e.degraded,
        pendingEmbeddings: e.pendingEmbeddings,
      }),
    )
    .digest("hex")
    .slice(0, 16);
  const day = new Date(e.now).toISOString().slice(0, 10).replace(/-/g, "");
  return `W/"gen-${e.generation}-${hash}-${day}"`;
}

function toIndex(c: Candidate): ObservationIndex {
  return {
    id: c.id,
    uid: c.uid,
    type: c.type,
    title: c.title,
    author: c.author,
    visibility: c.visibility,
    timestamp: c.timestamp,
    filePaths: c.filePaths,
  };
}

export async function buildServerSessionContext(a: {
  storage: KnowledgeStorage;
  embedder: Embedder | null;
  ps: ProjectScope;
  req: SessionContextRequest;
  now: number;
}): Promise<ContextResponse> {
  const { storage, ps, req } = a;
  const query = [req.query, contextQuery(req)].filter(Boolean).join(" ");
  const fileKeys = boostKeysFor(req.changedFiles).filter((k) =>
    k.startsWith("file:"),
  );
  const [core, recent, entityHits, hybrid] = await Promise.all([
    storage.core(ps, CORE_N),
    storage.recent(ps, RECENT_N),
    storage.entityHits(ps, fileKeys, ENTITY_N),
    query
      ? searchProject({
          storage,
          embedder: a.embedder,
          ps,
          req: { query, limit: HYBRID_N },
          now: a.now,
        })
      : Promise.resolve({ results: [] as ObservationIndex[] }),
  ]);
  const item = (o: ObservationIndex): ContextItem & ObservationIndex => ({
    ...o,
  });
  const ctx = buildSessionContext(
    {
      core: core.map(toIndex).map(item),
      recent: recent.map(toIndex).map(item),
      hybrid: hybrid.results.map(({ score: _s, ...o }) => item(o)),
      entityHits: entityHits.map(toIndex).map(item),
    },
    { budgetTokens: req.budgetTokens, diversify: false, now: a.now },
  );
  const out: ContextResponse = {
    text: ctx.text,
    items: ctx.items,
    usedTokens: ctx.usedTokens,
  };
  if (!a.embedder) out.degraded = "fts-only";
  return out;
}
