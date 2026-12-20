# Filtered Vector Candidates on the HNSW Path Fix Plan

Created: 2026-12-20
Status: VERIFIED
Approved: Yes
Iterations: 0
Worktree: No
Type: Bugfix

## Summary

**Symptom:** On a project above `exactMaxRows` (HNSW route), a search with a type, author or
validity filter returns fewer vector candidates than `limit`, or none, even though enough
matching rows exist.
**Trigger:** The `limit × HNSW_CHUNK_FACTOR` (4) nearest chunks belong mostly to rows the filters
reject. Validity (`includeInvalid` false, the default) is always applied, so an unfiltered search
is affected too when invalidated or superseded rows lie near the query.
**Root Cause:** `src/knowledge/server/storage/pg/search-sql.ts:75-83`. The HNSW branch takes
`ORDER BY d LIMIT $10` over `observation_vectors` alone, and only then joins `observations` and
applies `FILTER_O`. Rows rejected after the inner `LIMIT` are never replaced, so
`hnsw.iterative_scan = relaxed_order` (set in `hnswSettings`) has nothing to iterate for.

## Investigation

- Reproduced on pgvector/pg17 (throwaway container), plan forced to `hnsw`, 60 `decision` rows
  nearer than 20 `pattern` rows, `types: ["pattern"]`, `limit: 10`: exact → 10 vector
  candidates, HNSW → **0**.
- Visibility is NOT affected: `observation_vectors` carries `visibility`/`author` and has its own
  RLS policy (`schema.ts:197`), which is a filter on the index scan itself, so the iterative scan
  already continues past private rows (a private-rows probe returned 10 on both plans).
- Prototype: moving the `observations` join and `FILTER_O` **inside** the ordered `LIMIT`
  subquery returned 10 with `ef_search = 40` and 300 nearer non-matching rows. The plan was an
  `Index Scan using observation_vectors_hnsw` driving a `Nested Loop`, i.e. the iterative scan
  keeps pulling chunks until `$10` pass.
- ⚠️ At test scale the inner join used `observations_author` + a join filter instead of the
  primary key. Harmless at 320 rows; must be confirmed (`EXPLAIN`, latency) at 100k rows.
- The iterative scan is bounded by `hnsw.max_scan_tuples` (pgvector default 20 000). A very
  selective filter can still exhaust it — exactly the case where an exact scan of the filtered
  rows is cheap.
- `search-rescore.pg.test.ts` (frozen results) covers the keyword half only; unfiltered vector
  results are unchanged whenever no rejected row is among the nearest chunks.

## Behavior Contract

### Fix Property (C => P)

**When** a search takes the HNSW route and at least `limit` visible rows pass the filters,
**the vector list has `limit` candidates**, the nearest matching ones (relaxed order is re-sorted
by the outer `ORDER BY d`).
**When** the bounded iterative scan still finds fewer than `limit` and a type or author filter is
set, the vector half is re-run on the exact route for that query (filtered rows only), and its
list is used.

### Preservation Property (!C => unchanged)

- Exact route (≤ `exactMaxRows`) and the keyword half: unchanged (frozen rescore test stays green).
- Unfiltered HNSW searches with no rejected row among the nearest chunks: identical ids and order.
- 100k-row unfiltered vector search latency stays within the existing SLO (p95 150 ms) on the
  bench; the plan uses the HNSW index and the observations primary key.

## Fix Approach

**Files:** `src/knowledge/server/storage/pg/search-sql.ts`; tests in
`search-sql.pg.test.ts`;
`docs/knowledge-server.md` (Limits), master plan follow-up, `.sentinal/rules/sentinal-knowledge-server.md`.
**Strategy:**

1. HNSW branch: the inner subquery joins `observations o` and applies `FILTER_O` before
   `ORDER BY d LIMIT $10`; the outer query groups per observation as today (no second filter).
2. Exact fallback in `searchCandidates`: plan `hnsw`, vector list shorter than `limit`, and
   `types` or `author` set → run `buildCandidateSql({ vector: "exact", fts: false })` with exact
   params in the same transaction and use its vector list; report `vectorFallback: true` on
   `CandidateLists` (optional field, for metrics/tests). Not for validity alone: unfiltered
   projects with many invalid rows near the query are rare and an exact scan of every valid row
   at 100k is the cost HNSW exists to avoid.
3. If the 100k `EXPLAIN` shows a non-PK join, add the minimum hint that fixes it (e.g. an
   `o.id = v.observation_id` lateral lookup) and re-measure; record the numbers in the plan.

**Tests:**

- Regression (pg): HNSW route + type filter + nearer non-matching rows → `limit` candidates,
  same ids as the exact route; author filter likewise; invalidated near rows, no filter →
  `limit` valid candidates.
- Fallback (pg): `hnswSettings` with a tiny `max_scan_tuples` (SET LOCAL in the test) + a
  selective type filter → `vectorFallback: true` and the exact list.
- Preservation (pg): unfiltered HNSW search on clean data → identical ids/order before and after;
  `EXPLAIN` still contains `observation_vectors_hnsw`.
- Scale (manual, recorded): `tests/load/seed.ts` 100k project + `search-explain.bench.ts`,
  filtered and unfiltered p50/p95 before vs after.

## Progress Tracking

- [x] Task 1: Fix (regression tests → inner filter → fallback)
- [x] Task 2: Measure at 100k rows; docs
- [x] Task 3: Verify
      **Tasks:** 3 | **Done:** 3 | **Left:** 0

## Implementation Notes

- `SearchSqlOptions.maxScanTuples` (optional; absent = pgvector's 20 000) sets
  `hnsw.max_scan_tuples`; it is the seam that lets a test exhaust the iterative scan.
  `vectorHalf`, `vectorList` and `SearchRow` are exported for the forced-index test.
- At test scale the planner sorts instead of using the HNSW index, so the routed
  `searchCandidates` tests exercise the statement but not the index. The forced-index test
  (`enable_sort = off`, like the existing EXPLAIN test) asserts the plan uses
  `observation_vectors_hnsw`, the inner filter fills 10/10, and `max_scan_tuples = 20` triggers
  the fallback.
- Test vectors: near-identical vectors along one curve gave a badly connected HNSW graph (an
  unfiltered `LIMIT 400` scan reached 33 of 320 rows), so the tests add deterministic noise over
  all 384 dimensions.
- Against the old statement all four regression tests fail (the routed type/author tests
  assert `vectorFallback` is unset, so the fallback cannot hide a broken inner filter).
- pgvector in `pgvector/pgvector:pg17` reports extension version 1.0.0.

## Measurements (Task 2)

`tests/load/seed.ts`, the 100k project (one laptop, throwaway pgvector/pg17 container). 10% of
rows retagged `pattern`, 1% `decision`. 50 cluster query vectors, `limit` 50, `ef_search` 100,
HNSW statement run directly in a `withScope` transaction (warm cache, ms):

| Filter     | Statement | p50  | p95  | candidates (min / avg) | plan                   |
| ---------- | --------- | ---- | ---- | ---------------------- | ---------------------- |
| none       | old       | 7.5  | 12.2 | 50 / 50                | HNSW index + PK        |
| none       | new       | 8.0  | 13.1 | 50 / 50                | HNSW index + PK        |
| `pattern`  | old       | 6.9  | 9.9  | 13 / 20.8              | HNSW index + PK        |
| `pattern`  | new       | 41.7 | 55.0 | 50 / 50                | HNSW index + PK        |
| `decision` | old       | 7.8  | 11.2 | 0 / 1.9                | HNSW index + PK        |
| `decision` | new       | 38.0 | 79.6 | 50 / 50                | planner: exact (no IX) |

- The join is `observations_pkey` at 100k (the `observations_author` pick was a test-scale
  artifact), so no hint was needed.
- Unfiltered latency is unchanged. Filtered queries cost more because they now actually scan
  until the list is full, and stay within the 150 ms p95 SLO.
- No query needed the exact fallback at 100k (the iterative scan, or the planner's own exact
  plan for the 1% filter, filled every list).

## Tasks

### Task 1: Fix

**Objective:** The HNSW vector list is filled with matching rows; exact fallback for selective
type/author filters.
**Files:** `src/knowledge/server/storage/pg/search-sql.ts`, `search-sql.pg.test.ts`
**TDD:** Write the regression + fallback tests → verify FAIL (0 / short lists) → implement →
verify all PASS, including `search-rescore.pg.test.ts` and `search-prune.pg.test.ts`.
**Verify:** `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/`

### Task 2: Measure at 100k rows; docs

**Objective:** Prove the plan and latency at scale; close the follow-up.
**Files:** this plan (numbers), `docs/knowledge-server.md` (remove the "Filtered vector search"
Limit), `docs/plans/2026-12-18-distributed-knowledge-server.md` (mark "Filtered vector
candidates" done; also mark "OpenCode 2 TDD guard and relative write paths" resolved — it was the
pre-v1.50.1 plugin, fixed by `0aaeb2f`, verified live on v1.52.0 2026-12-20),
`.sentinal/rules/sentinal-knowledge-server.md`.
**Verify:** seeded 100k project; `bun src/knowledge/server/bench/search-explain.bench.ts`
before/after, EXPLAIN contains `observation_vectors_hnsw` and a primary-key lookup.

### Task 3: Verify

**Objective:** Full suite + quality checks.
**Verify:** `bun test --timeout 30000` (with and without `SENTINAL_TEST_PG_URL`),
`bun run typecheck && bun run typecheck:plugin`, eslint, prettier.
