/**
 * In-flight request tracking for a graceful stop (Phase 4, HA): `stop()`
 * stops the listener accepting, then waits ≤ `DRAIN_MS` for the requests
 * already being handled before the pool and the embedder close under them.
 * Responses are buffered JSON, so a resolved `fetch` is a finished request.
 */
type Fetch<A extends unknown[]> = (...args: A) => Promise<Response>;

export interface InFlight<A extends unknown[]> {
  fetch: Fetch<A>;
  inFlight(): number;
  /** True once idle; false when `budgetMs` ran out first. */
  drain(budgetMs: number): Promise<boolean>;
}

export function trackInFlight<A extends unknown[]>(
  inner: Fetch<A>,
): InFlight<A> {
  let n = 0;
  const idle: (() => void)[] = [];
  return {
    async fetch(...args) {
      n++;
      try {
        return await inner(...args);
      } finally {
        n--;
        if (n === 0) for (const w of idle.splice(0)) w();
      }
    },
    inFlight: () => n,
    async drain(budgetMs) {
      if (n === 0) return true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const done = await Promise.race([
        new Promise<boolean>((r) => idle.push(() => r(true))),
        new Promise<boolean>((r) => {
          timer = setTimeout(() => r(false), budgetMs);
        }),
      ]);
      clearTimeout(timer);
      return done;
    },
  };
}
