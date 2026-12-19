/**
 * Batched usage recording (Phase 10): ids returned by `memory_get` /
 * `memory_search` are collected in memory and written in one transaction
 * after `delayMs` (an `unref`'d timer, so it never keeps a process alive),
 * as soon as `maxIds` are pending, or on an explicit `flush()` (`close()`).
 * Usage bumps `use_count` / `last_used_at` and never changes `timestamp`.
 */

export interface UsageRecorderOptions {
  delayMs?: number;
  maxIds?: number;
}

export class UsageRecorder {
  private pendingIds: number[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly delayMs: number;
  private readonly maxIds: number;

  constructor(
    private readonly write: (ids: number[], at: number) => void,
    opts: UsageRecorderOptions = {},
  ) {
    this.delayMs = opts.delayMs ?? 2000;
    this.maxIds = opts.maxIds ?? 100;
  }

  record(ids: readonly number[]): void {
    if (ids.length === 0) return;
    this.pendingIds.push(...ids);
    if (this.pendingIds.length >= this.maxIds) {
      this.flush();
      return;
    }
    if (!this.timer) {
      this.timer = setTimeout(() => this.flush(), this.delayMs);
      (this.timer as { unref?: () => void }).unref?.();
    }
  }

  /** Write everything pending now. Never throws. */
  flush(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    if (this.pendingIds.length === 0) return;
    const ids = this.pendingIds;
    this.pendingIds = [];
    try {
      this.write(ids, Date.now());
    } catch {
      // usage is advisory — a closed DB or a busy lock loses one batch
    }
  }

  pending(): number {
    return this.pendingIds.length;
  }
}
