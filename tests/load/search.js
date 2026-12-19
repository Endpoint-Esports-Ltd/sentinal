/* global __ENV -- k6 runtime globals */
// Search latency per project size, warm (repeated queries: result cache)
// and cold (unique queries: result + query-embedding cache misses).
// Scenarios run one after another; each is a constant arrival rate.
//
// Env: SIZES (default 1000,10000,100000), RATE (req/s, default 20),
// DURATION (per scenario, default 30s), plus lib.js's.
import { search, SUMMARY_STATS, summaryTo } from "./lib.js";
import { SEARCH, ERRORS } from "./thresholds.js";

const SIZES = (__ENV.SIZES || "1000,10000,100000").split(",");
const RATE = Number(__ENV.RATE || 20);
const DURATION = __ENV.DURATION || "30s";
const SECONDS = parseInt(DURATION, 10) + 5;

const scenarios = {};
const thresholds = Object.assign({}, ERRORS);
let start = 0;
for (const size of SIZES) {
  for (const cache of ["warm", "cold"]) {
    scenarios[`search_${size}_${cache}`] = {
      executor: "constant-arrival-rate",
      rate: RATE,
      timeUnit: "1s",
      duration: DURATION,
      preAllocatedVUs: 20,
      maxVUs: 100,
      startTime: `${start}s`,
      exec: cache === "cold" ? "cold" : "warm",
      env: { SIZE: size },
    };
    start += SECONDS;
    const base = `http_req_duration{name:search,size:${size}}`;
    const targets = SEARCH[base];
    if (targets) {
      thresholds[base] = targets;
      thresholds[`http_req_duration{name:search,size:${size},cache:${cache}}`] =
        targets;
    }
  }
}

export const options = {
  scenarios,
  thresholds,
  summaryTrendStats: SUMMARY_STATS,
  discardResponseBodies: true,
};

export function warm() {
  search(__ENV.SIZE, false);
}

export function cold() {
  search(__ENV.SIZE, true);
}

export function handleSummary(data) {
  return summaryTo(data);
}
