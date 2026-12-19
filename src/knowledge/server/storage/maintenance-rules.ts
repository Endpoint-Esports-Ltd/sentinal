/**
 * Maintenance constants shared by the in-memory and Postgres storages.
 * Copied from the local `decayQualityScores` (src/memory/maintenance.ts) —
 * the server must not import src/memory — and pinned by a test:
 * new score = min(current, max(0.1, rate ^ (age / 30 days))); it never rises.
 */
export const DECAY_RATES: Readonly<Record<string, number>> = {
  decision: 0.95,
  discovery: 0.9,
  pattern: 0.85,
  fix: 0.8,
  error: 0.75,
};

export const MIN_QUALITY = 0.1;
export const DECAY_PERIOD_MS = 30 * 86_400_000;
/** The local `memory_maintain prune` default. */
export const DEFAULT_PRUNE_THRESHOLD = 0.15;

const BUCKETS = ["0.0-0.2", "0.2-0.4", "0.4-0.6", "0.6-0.8", "0.8-1.0"];

/** Quality histogram bucket (fifths; 1.0 falls in the top bucket). */
export function qualityBucket(score: number): string {
  const i = Math.min(BUCKETS.length - 1, Math.max(0, Math.floor(score * 5)));
  return BUCKETS[i]!;
}
