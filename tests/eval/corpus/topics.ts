/**
 * Hand-written, entirely fictional topics for the synthetic eval corpus.
 * Repos, modules, identifiers and errors are invented; nothing here comes
 * from a real memory database.
 *
 * Per topic: two aspects (anchor observations) with a paraphrase each (set
 * A), one re-phrasing of aspect 0 that shares no content word with it
 * (set D), identifiers (set B) and two error lines with their fixes (set C).
 */

import { TOPICS_A } from "./topics-a.js";
import { TOPICS_B } from "./topics-b.js";
import { TOPICS_C } from "./topics-c.js";

export interface Aspect {
  title: string;
  doc: string;
  /** Set A query: a paraphrase of the aspect. */
  para: string;
}

export interface TopicError {
  line: string;
  fix: string;
}

export interface Topic {
  key: string;
  repo: string;
  area: string;
  files: [string, string, string];
  idents: [string, string, string];
  aspects: [Aspect, Aspect];
  /** Set D query for aspect 0: no content word in common with it. */
  d: string;
  errors: [TopicError, TopicError];
}

export const TOPICS: Topic[] = [...TOPICS_A, ...TOPICS_B, ...TOPICS_C];

/** Generic, cross-topic sentences: shared vocabulary makes distractors. */
export const GENERIC_NOTES: string[] = [
  "Added a retry with a short backoff around the network call.",
  "The cache is now keyed per tenant to avoid leaking data between accounts.",
  "Moved the configuration into an environment variable with a safe default.",
  "Added a metric and a dashboard panel to watch the failure rate.",
  "The worker now processes items in batches of one hundred.",
  "Wrapped the handler in a timeout so a slow dependency cannot block the queue.",
  "Logged the request id with every error to make tracing easier.",
  "The test now uses a fake clock instead of sleeping.",
  "Replaced a manual loop with a bulk database query.",
  "Documented the behaviour in the module header.",
  "Feature is behind a flag until the rollout finishes.",
  "Reduced memory usage by streaming instead of buffering.",
];

export const INTENTS = [
  "bug",
  "how it works",
  "design decision",
  "failure",
  "changes",
  "where is it used",
  "fix",
  "gotcha",
];
