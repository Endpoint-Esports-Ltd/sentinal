/**
 * Query-embedding LRU, keyed by `model|dtype|normalized text`.
 *
 * Agents repeat queries (session-start, retries), and a cached vector costs
 * nothing, while a cache miss costs ~2–4 ms of CPU. Documents are never
 * cached — each is embedded once and stored.
 */

/** Small LRU over a Map (insertion order = recency order). */
export class LruCache<V> {
  private readonly map = new Map<string, V>();

  constructor(private readonly max: number) {}

  get size(): number {
    return this.map.size;
  }

  get(key: string): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) return undefined;
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: string, value: V): void {
    if (this.max <= 0) return;
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.max) {
      const oldest = this.map.keys().next().value as string;
      this.map.delete(oldest);
    }
  }

  clear(): void {
    this.map.clear();
  }
}

/** NFC, trimmed, whitespace collapsed. Case is preserved (models are cased). */
export function normalizeQueryText(text: string): string {
  return text.normalize("NFC").trim().replace(/\s+/g, " ");
}

export function queryCacheKey(
  modelId: string,
  dtype: string,
  text: string,
): string {
  return `${modelId}|${dtype}|${normalizeQueryText(text)}`;
}
