/* global __ENV -- k6 runtime globals */
// Mixed load: a write burst (every write queues an embed job, so the embed
// worker is busy for the whole run) while searches run at a steady rate.
// This is the SLO gate: search p95/p99 on the api replica during an embed
// batch. Run against split api/embed replicas and against `--role all`.
//
// Env: SIZE (default 10000), RATE (searches/s, default 20), WRITE_RATE
// (writes/s, default 20), DURATION (default 60s).
import { search, write, SUMMARY_STATS, summaryTo } from "./lib.js";
import { SEARCH, WRITE, ERRORS } from "./thresholds.js";

const SIZE = __ENV.SIZE || "10000";
const DURATION = __ENV.DURATION || "60s";

const searchTargets = SEARCH[`http_req_duration{name:search,size:${SIZE}}`];

export const options = {
  scenarios: {
    writes: {
      executor: "constant-arrival-rate",
      rate: Number(__ENV.WRITE_RATE || 20),
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 100,
      exec: "writer",
    },
    searches: {
      executor: "constant-arrival-rate",
      rate: Number(__ENV.RATE || 20),
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 100,
      exec: "searcher",
    },
  },
  thresholds: Object.assign(
    { [`http_req_duration{name:search,size:${SIZE}}`]: searchTargets },
    WRITE,
    ERRORS,
  ),
  summaryTrendStats: SUMMARY_STATS,
  discardResponseBodies: true,
};

export function writer() {
  write(SIZE);
}

export function searcher() {
  // Half cold, half warm: the gate is not flattered by the result cache.
  search(SIZE, Math.random() < 0.5);
}

export function handleSummary(data) {
  return summaryTo(data);
}
