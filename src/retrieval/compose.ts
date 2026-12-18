/**
 * Composed embedding text — one vector per observation.
 *
 * Spike variant "ii" (2026-12-18): `type | title | tags | files` on the first
 * line, then the content. It replaced one vector per field and per tag
 * (5.5× fewer rows) and, fused with identifier FTS, scored best.
 */

export interface ComposableObservation {
  type: string;
  title: string;
  content: string;
  tags?: readonly string[];
  filePaths?: readonly string[];
}

function basename(path: string): string {
  const parts = path.split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
}

/** `type | title | tags: a, b | files: x.ts, y.ts\ncontent`. */
export function composeEmbeddingText(obs: ComposableObservation): string {
  const tags = (obs.tags ?? []).join(", ");
  const files = (obs.filePaths ?? []).map(basename).join(", ");
  return `${obs.type} | ${obs.title} | tags: ${tags} | files: ${files}\n${obs.content}`;
}
