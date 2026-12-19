/**
 * Test double for the knowledge server (Phase 5 tests): Phase 2's in-memory
 * app (`makeApp`) behind a `fetch`, plus call recording and outage/failure
 * injection. Principals are chosen by `Authorization: Bearer <name>` (see
 * `server/testing/app-fixture.ts`: `alice`, `bob`, `reader`, …).
 */
import { makeApp, type FixtureOptions } from "../server/testing/app-fixture.js";

import type { FetchFn } from "./http.js";

export async function fakeServer(opts: FixtureOptions = {}) {
  const f = await makeApp(opts);
  const calls: string[] = [];
  let down = false;
  const failures: number[] = [];
  const fetch: FetchFn = async (input, init) => {
    const req =
      input instanceof Request
        ? new Request(input, init)
        : new Request(String(input), init);
    calls.push(`${req.method} ${new URL(req.url).pathname}`);
    if (down) throw new TypeError("fetch failed: connection refused");
    const status = failures.shift();
    if (status !== undefined) {
      return Response.json({ error: "INTERNAL" }, { status });
    }
    return f.app.fetch(req);
  };
  return {
    ...f,
    fetch,
    calls,
    setDown: (v: boolean) => {
      down = v;
    },
    /** The next N requests answer these statuses instead of the app. */
    failNext: (...statuses: number[]) => {
      failures.push(...statuses);
    },
  };
}
