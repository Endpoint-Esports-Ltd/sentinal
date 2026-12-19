/* global __ENV, __VU, open -- k6 runtime globals */
// Shared k6 helpers (Phase 4 Task 15). Runs inside grafana/k6, not Bun;
// verified by running the suite (run.sh), not by a unit test.
//
// Env: BASE_URL (server), TOKEN (bearer), SEED (seed.json inside the
// container), SUMMARY (where handleSummary writes its JSON).
import http from "k6/http";
import { check } from "k6";
import { SharedArray } from "k6/data";

export const BASE_URL = __ENV.BASE_URL || "http://host.docker.internal:7531";
const TOKEN = __ENV.TOKEN;

const seed = JSON.parse(open(__ENV.SEED || "/load/seed.json"));
export const PROJECTS = seed.projects;
export const QUERIES = new SharedArray("queries", () => seed.queries);

const HEADERS = {
  authorization: `Bearer ${TOKEN}`,
  "content-type": "application/json",
};

export function pick(xs) {
  return xs[Math.floor(Math.random() * xs.length)];
}

function tagged(base, extra) {
  return Object.assign(base, extra || {});
}

/**
 * Search. `cold` appends a never-seen token, so the request misses both the
 * result cache and the query-embedding cache; warm repeats seeded queries.
 */
export function search(size, cold, tags) {
  const suffix = cold ? ` u${Math.random().toString(36).slice(2, 10)}` : "";
  const res = http.post(
    `${BASE_URL}/v1/projects/${PROJECTS[size]}/search`,
    JSON.stringify({ query: pick(QUERIES) + suffix, limit: 10 }),
    {
      headers: HEADERS,
      tags: tagged(
        { name: "search", size: String(size), cache: cold ? "cold" : "warm" },
        tags,
      ),
    },
  );
  check(res, { "search 200": (r) => r.status === 200 });
  return res;
}

/** Session context; with `etag`, sends If-None-Match and expects 304. */
export function sessionContext(size, branch, etag, tags) {
  const headers = Object.assign({}, HEADERS);
  if (etag) headers["if-none-match"] = etag;
  const res = http.post(
    `${BASE_URL}/v1/projects/${PROJECTS[size]}/session-context`,
    JSON.stringify({ branch, changedFiles: [`src/${branch}.ts`] }),
    {
      headers,
      tags: tagged(
        { name: etag ? "session-304" : "session", size: String(size) },
        tags,
      ),
    },
  );
  check(res, { "session ok": (r) => r.status === (etag ? 304 : 200) });
  return res;
}

let n = 0;
/** One new team observation: the write ack (and one queued embed job). */
export function write(size, tags) {
  n += 1;
  const res = http.post(
    `${BASE_URL}/v1/projects/${PROJECTS[size]}/observations`,
    JSON.stringify({
      uid: uuidV7(),
      sessionId: "load",
      type: "discovery",
      title: `load write ${__VU}-${n} ${pick(QUERIES)}`,
      content: `${pick(QUERIES)} ${pick(QUERIES)} ${pick(QUERIES)} written by the load suite`,
      filePaths: [],
      tags: [],
      metadata: {},
      timestamp: Date.now(),
      visibility: "team",
    }),
    {
      headers: HEADERS,
      tags: tagged({ name: "write", size: String(size) }, tags),
    },
  );
  check(res, { "write 201": (r) => r.status === 201 });
  return res;
}

function uuidV7() {
  const ms = Date.now().toString(16).padStart(12, "0");
  const hex = (k) =>
    Array.from({ length: k }, () =>
      Math.floor(Math.random() * 16).toString(16),
    ).join("");
  const variant = (8 + Math.floor(Math.random() * 4)).toString(16);
  return `${ms.slice(0, 8)}-${ms.slice(8)}-7${hex(3)}-${variant}${hex(3)}-${hex(12)}`;
}

export const SUMMARY_STATS = [
  "avg",
  "min",
  "med",
  "max",
  "p(50)",
  "p(95)",
  "p(99)",
  "count",
];

export function summaryTo(data) {
  return {
    [__ENV.SUMMARY || "/load/out/summary.json"]: JSON.stringify(data, null, 2),
  };
}
