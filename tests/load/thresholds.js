// The master plan's server-side SLO table as k6 thresholds (Phase 4 Task 15).
// Never abortOnFail: a run always completes, and run.sh reports each
// threshold's verdict in the summary.
//
// | Operation                         | Target                   |
// | Search, 1k-row project            | p50 ≤ 30 ms, p95 ≤ 80 ms |
// | Search, 10k-row project           | p50 ≤ 40 ms, p95 ≤ 80 ms |
// | Search, 100k-row project          | p95 ≤ 150 ms             |
// | Session context                   | p95 ≤ 200 ms             |
// | Session context, 304 (unchanged)  | p95 ≤ 20 ms              |
// | Write ack                         | p95 ≤ 50 ms              |
//
// Query embedding (p95 ≤ 15 ms) and embedding lag (p95 ≤ 2 s) are server
// histograms; run.sh reads them from /metrics.

export const SEARCH = {
  "http_req_duration{name:search,size:1000}": ["p(50)<=30", "p(95)<=80"],
  "http_req_duration{name:search,size:10000}": ["p(50)<=40", "p(95)<=80"],
  "http_req_duration{name:search,size:100000}": ["p(95)<=150"],
};

export const SESSION = {
  "http_req_duration{name:session}": ["p(95)<=200"],
  "http_req_duration{name:session-304}": ["p(95)<=20"],
};

export const WRITE = {
  "http_req_duration{name:write}": ["p(95)<=50"],
};

export const ERRORS = {
  checks: ["rate>0.99"],
};
