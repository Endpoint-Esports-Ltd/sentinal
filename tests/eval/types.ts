/**
 * Retrieval eval harness — shared types.
 *
 * A corpus holds observations, graded queries (sets A–D, mirroring the
 * 2026-12-18 embedding spike) and session-start cases. Results and
 * baselines carry ids and numbers only — never query or observation text.
 */

export type ObservationId = number | string;

export interface EvalObservation {
  id: ObservationId;
  type: string;
  title: string;
  content: string;
  filePaths: string[];
  tags: string[];
  /** Epoch ms. */
  timestamp: number;
  shared?: boolean;
}

/**
 * A paraphrase, B `<identifier> <intent>`, C first error line,
 * D no-shared-words re-phrasing (reported separately, not in "all").
 */
export type QuerySet = "A" | "B" | "C" | "D";

export interface EvalQuery {
  qid: string;
  set: QuerySet;
  query: string;
  /** Observation id → relevance grade (> 0 = relevant). */
  rel: Record<string, number>;
}

export interface SessionStartContext {
  branch: string;
  plan?: string;
  task?: string;
  changedFiles: string[];
  lastPrompt?: string;
}

export interface SessionStartCase {
  sid: string;
  /** Epoch ms used as "now" for freshness. */
  now: number;
  context: SessionStartContext;
  rel: Record<string, number>;
}

export interface EvalCorpus {
  name: string;
  version: number;
  observations: EvalObservation[];
  queries: EvalQuery[];
  sessions?: SessionStartCase[];
}

export interface SessionContextResult {
  ids: ObservationId[];
  /** Tokens the packed context would inject. */
  tokens: number;
}

export interface RetrievalAdapter {
  name: string;
  index(observations: readonly EvalObservation[]): Promise<void>;
  search(query: string, k: number): Promise<ObservationId[]>;
  sessionContext?(
    c: SessionStartCase,
    budget: number,
    opts: { diversify: boolean },
  ): Promise<SessionContextResult>;
  close?(): Promise<void>;
}

export interface Metrics {
  r5: number;
  r10: number;
  mrr: number;
  ndcg: number;
}

export interface QueryResult extends Metrics {
  qid: string;
  set: QuerySet;
}

export interface SetSummary extends Metrics {
  n: number;
}

export interface Interval {
  mean: number;
  lo: number;
  hi: number;
}

export interface SessionSummary {
  recall: number;
  tokens: number;
}

export interface EvalResult {
  adapter: string;
  corpus: string;
  corpusVersion: number;
  perQuery: QueryResult[];
  summary: Record<string, SetSummary>;
  sessions?: {
    budget: number;
    plain: SessionSummary;
    diversified: SessionSummary;
    /** Paired bootstrap of per-case recall (diversified − plain). */
    diversifyDelta: Interval;
  };
}

export interface Baseline {
  corpus: string;
  corpusVersion: number;
  adapter: string;
  perQuery: QueryResult[];
  summary: Record<string, SetSummary>;
}
