/* global __ENV, __VU -- k6 runtime globals */
// Session start: the composite /session-context endpoint, first fetch
// (200, new inputs per iteration) and revalidation (304 with If-None-Match).
//
// Env: SIZE (default 10000), RATE (default 10/s), DURATION (default 30s).
import { sessionContext, SUMMARY_STATS, summaryTo } from "./lib.js";
import { SESSION, ERRORS } from "./thresholds.js";

const SIZE = __ENV.SIZE || "10000";
const RATE = Number(__ENV.RATE || 10);
const DURATION = __ENV.DURATION || "30s";

export const options = {
  scenarios: {
    session: {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 100,
      exec: "start",
    },
  },
  thresholds: Object.assign({}, SESSION, ERRORS),
  summaryTrendStats: SUMMARY_STATS,
};

let i = 0;
export function start() {
  i += 1;
  // A new branch per iteration: the 200 path computes the context.
  const branch = `feat/load-${__VU}-${i}-${Date.now()}`;
  const first = sessionContext(SIZE, branch);
  const etag = first.headers.Etag || first.headers.ETag || first.headers.etag;
  // Same inputs again: the 304 path.
  if (etag) sessionContext(SIZE, branch, etag);
}

export function handleSummary(data) {
  return summaryTo(data);
}
