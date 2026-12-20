# Knowledge Search: 10k Latency and Query-Embedding p95

Created: 2026-12-20
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature

## Summary

**Goal:** Close the last open search follow-up of the
[distributed knowledge server](2026-12-18-distributed-knowledge-server.md): search p50 on a
10k-row project (54 ms against 30 ms on dedicated hardware) and query-embedding p95 in the
search phase (19.9 ms against 15 ms). Results must not change.

**User decisions (2026-12-20):** run the vector and keyword halves in parallel, then try
keyword-half optimizations that keep results identical, and report the measured outcome; the
user decides about the 30 ms target if it is still missed. Cap embed threads on the API replicas
in the multi-host load script, in the same PR.

## Investigation (local, throwaway pgvector/pg17, `tests/load/seed.ts`, 50 queries, warm)

| 10k project                          | p50 ms | p95 ms |
| ------------------------------------ | ------ | ------ |
| today: one statement, halves serial  | 56.6   | 61.5   |
| prototype: halves on two connections | 40.7   | 47.0   |
| keyword half alone                   | 39.5   | 42.7   |
| exact vector half alone              | 20.2   | 23.7   |

- The local numbers match the dedicated-hardware run (54 ms), so the miss reproduces here.
- Keyword half at 10k (`EXPLAIN ANALYZE`, 41.7 ms): `hit` + `m` (every row tested against the
  OR query, then each term × simple/English form) ~15 ms; pass-1 scoring + top-1000 sort ~10 ms;
  pass-2 tf rescoring of the 1 000-row pool ~13 ms. The common query word matches 67% of rows,
  and pruning (≥ 30k rows) cannot apply: the rare-term pool (~130 rows) never fills.
- Query-embedding p95: `deploy/compose/load/run-multihost.sh` sets `EMBED_THREADS=0` (every
  core) for every server, including the two API replicas sharing one 8-thread node. Two ONNX
  runtimes each using all threads oversubscribe the node under concurrent searches. The server
  default is 1 thread (`config.ts:159`).
- Read-your-writes: the `x-sentinal-min-lsn` wait runs in the route before any read, so two
  search transactions both start after it. Each half completes on its own connection and never
  waits for the other, so a full pool queues but cannot deadlock.

## Scope

**In:** `searchCandidates` runs the vector half and the keyword half as two `withScope`
transactions concurrently (each with its own `searchSettings`); keyword-half statement
optimizations that keep results identical; `run-multihost.sh` thread caps; docs.
**Out:** changing `BM25_POOL_FACTOR`, scoring, pruning thresholds or any result; SLO targets
(the user decides after measurement); the HNSW route's routing threshold.

## Approach

1. **Parallel halves.** `searchCandidates` → `Promise.all([vectorPart, keywordPart])`. The
   vector part: `buildCandidateSql({vector, fts: false})` + `vectorHalf` (fallback unchanged).
   The keyword part: `pruneSplit` → pruned statement / acceptance / full fallback, all with
   `vector: "none"`. `plan`, `prune`, `vectorFallback` are reported as today. A query with no
   vector or no terms runs one transaction only. Each transaction is one connection from the
   pool (`DB_MAX`, default 10).
2. **Keyword-half experiments** (each measured with the bench; kept only if results stay
   identical and the 10k p50 improves beyond noise): (a) compute each hit row's matched terms
   once and derive `m`/df from it instead of re-testing every term; (b) avoid materializing `m`
   twice (df + w); (c) cheaper pass-2 tf lookup. Rejected experiments are recorded here.
3. **Embed threads.** `run-multihost.sh`: `LOAD_EMBED_THREADS_API` (default
   `max(1, cores ÷ 2)` of the API node for the two replicas, `cores` for `--role all`);
   `LOAD_EMBED_THREADS` stays the embed node's setting (default 0).

### Plan review changes (iteration 1)

- **Files:** `searchCandidates` and the half runners move to `search-run.ts`. `search-sql.ts`
  keeps the SQL builders. `storage.ts` imports `searchCandidates` from `search-run.ts` (a re-export from `search-sql.ts` would be an import cycle).
- **`projects` reads:** each half's first statement reads only what it needs: the vector half
  `row_count` (routing), the keyword half `tsv_rows` (pruning).
- **Settlement:** `Promise.allSettled`, then throw the first rejection, so no transaction
  outlives the search. A test makes one half fail.
- **Pruned keyword-only statement:** a regression test checks that `buildCandidateSql({vector:
  "none", fts: true, prune: true})` gives the same `pool_rows`/`pool_low`, and the same
  hit/fallback decision, as the combined statement. Includes an empty and a short pool.
- **Concurrency test:** a test-only barrier option (`SearchSqlOptions.halfBarrier`, awaited
  inside each transaction after its first statement). Serial code deadlocks it, so the test
  fails on a timeout every time; parallel code passes every time. No `pg_stat_activity` timing.
- **Load cost:** each search holds 2 connections and up to 2 × `work_mem`. A local concurrent
  bench (8 clients) compares p50/p95 serial vs parallel before the change is kept; the cost goes
  in `HA.md` and the operations guide.
- **Embed threads:** passed per container with `-e` (it overrides `server.env`): the API
  replicas get `LOAD_EMBED_THREADS_API`, `--role all` gets `LOAD_EMBED_THREADS_ALL` (default 0 =
  every core of the API host), and the embed node keeps `LOAD_EMBED_THREADS`. The report prints all
  three. Measuring the replicas at 1 thread vs cores ÷ 2 needs the user's hosts, so the script
  only takes the values; the user's run picks the default.
- **Task 4** also runs the canary, eval adapter, embed queue and storage contract tests. The
  canary and eval run searches concurrently, so each now takes 2 connections.

## Results (local, throwaway pgvector/pg17 on a laptop, load seed, warm)

**Task 1 — parallel halves, kept.** Old single statement vs `search-run.ts`, p50 / p95 ms:

| Rows | Clients | Old           | New           |
| ---- | ------- | ------------- | ------------- |
| 1k   | 1       | 20.0 / 32.7   | 16.7 / 26.8   |
| 1k   | 8       | 22.0 / 30.7   | 23.6 / 33.3   |
| 10k  | 1       | 62.8 / 85.9   | 45.9 / 72.3   |
| 10k  | 8       | 148.5 / 220.1 | 149.7 / 223.5 |
| 100k | 1       | 129.2 / 184.1 | 117.5 / 134.0 |
| 100k | 8       | 361.3 / 726.4 | 323.8 / 557.4 |

With spare database cores the search costs about max(halves) instead of their sum. On a
saturated container (8 clients) it is even at 1k/10k and better at 100k, so it does not hurt
under load.

**Task 2 — keyword-half experiments, none kept.** Each was checked for identical rows (id and
score) on 50 queries. Keyword half alone, p50 ms:

| Variant                                                      | 1k    | 10k   | Verdict                             |
| ------------------------------------------------------------ | ----- | ----- | ----------------------------------- |
| current statement                                            | 13.3  | 37.3  | —                                   |
| A: no `hit` CTE, `m` straight from `observations` × terms    | 14.9  | 41.6  | slower                              |
| B: `m AS MATERIALIZED`                                       | 12.9  | 38.6  | noise                               |
| C: `hit AS MATERIALIZED`                                     | 13.7  | 64.5  | slower                              |
| E: pass 1 without `array_agg`, pass 2 joins `w` back         | 137.1 | 9 006 | far slower (`w` rescanned per row)  |
| F: pass 2 unnests each pool row's tsvector once for all terms | 13.9  | 36.8  | noise                               |

At 10k the keyword half is ~37 ms: the common word matches 67% of the rows, and each one is
matched and scored. Pruning applies only from 30k rows. A 30 ms p50 at 10k would need a
different scoring design (e.g. a smaller pass-2 pool, which changes results and was ruled out),
so that is the user's decision after the dedicated-hardware run.

**Task 3 — `run-multihost.sh`.** `LOAD_EMBED_THREADS_API` (default half the API host's cores, at
least 1), `LOAD_EMBED_THREADS_ALL` (default 0) and `LOAD_EMBED_THREADS` (embed node, default 0),
passed per container with `-e`. The report prints all three. `bash -n` passes; shellcheck is
not installed here.

## Dedicated hardware (2026-12-20, `run-multihost.sh`)

Same topology as the 2026-12-19 run: Postgres on a 16-core Threadripper PRO (cpuset
`0-13,16-29`), k6 on its other 2 cores (`14-15,30-31`), 2 api replicas + Caddy (later
`--role all`) on an 8-thread Xeon E3-1240 v6, the embed replica on an 8-thread Xeon E3-1240 v5,
one LAN. Run 3 is the same-day baseline: `LOAD_REF=origin/main` (code before this plan and
before the filtered-candidates fix) with every core per api replica, as before. ms:

| Measure (target)                                 | 3: baseline | 1: this branch, api 4 threads | 2: this branch, api 1 thread |
| ------------------------------------------------ | ----------- | ----------------------------- | ---------------------------- |
| search 10k p50 (30)                              | 50.6        | **37.3**                      | 40.8                         |
| search 10k p95 (80)                              | 61.0        | 44.5                          | 51.3                         |
| search 1k p50 (30)                               | 21.5        | 19.8                          | 22.9                         |
| search 100k p95 (150)                            | 139.8       | 129.7                         | 133.5                        |
| mixed-split search 10k p50                       | 57.5        | 42.2                          | 45.2                         |
| mixed-all search 10k p50                         | 60.1        | 38.0                          | 38.6                         |
| query embedding p95, search phase (15)           | 20.1        | **9.4**                       | 15.7                         |
| query embedding p95, mixed-split                 | 9.8         | 9.4                           | 20.2                         |
| write ack p95 (50), split / all                  | 7.0 / 11.7  | 6.3 / 11.6                    | —                            |
| embedding lag p95 (2 000), split                 | —           | 236                           | —                            |

- **Query-embedding p95 passes** with the new default (half the API host's cores per replica).
  1 thread is slower under load (15.7 / 20.2 ms), and every core reproduces the miss (20.1 ms).
- **10k p50 improves by 26% (50.6 → 37.3 ms) but still misses 30 ms.** Its p95 passes. The
  remaining time is the keyword half (see Task 2).
- Nothing else regressed. All three hosts were left without `mhload-*` containers or work dirs.

## Behavior Contract

- **Snapshots:** without pruning, both lists used to come from one statement, so they saw the
  same data. Split, they come from two transactions. A write committed between the two can
  appear in one list and not the other. On unchanging data the results are identical, and the
  pruned path already used several statements. This is documented in `HA.md`.

- `searchCandidates` returns the same `vector`/`fts` lists (ids, order), `plan`, `prune` and
  `vectorFallback` as before for every query: `search-rescore.pg.test.ts` (frozen, 220 queries),
  `search-prune.pg.test.ts`, `search-sql.pg.test.ts` and the storage contract stay green.
- New test: the two halves run concurrently (an injected/observed overlap, e.g. both
  transactions open at once via `pg_stat_activity` or a timing-independent hook).
- Errors in either half reject the search (no partial lists).

## Progress Tracking

- [x] Task 1: Parallel halves
- [x] Task 2: Keyword-half experiments
- [x] Task 3: Multi-host embed threads; docs
- [x] Task 4: Verify (local; the dedicated-hardware run is tracked in the master plan)
      **Tasks:** 4 | **Done:** 4 | **Left:** 0

## Tasks

### Task 1: Parallel halves

**Files:** `src/knowledge/server/storage/pg/search-sql.ts` (split if it passes 400 lines, e.g.
`search-run.ts`), `search-sql.pg.test.ts`.
**TDD:** concurrency test fails first (one transaction today) → implement → all pg search tests
green, frozen tests unchanged.

### Task 2: Keyword-half experiments

**Files:** `search-sql.ts` (fts statement), this plan (measurements).
**Verify:** `search-rescore.pg.test.ts` + `search-prune.pg.test.ts` green after each kept change;
`search-explain.bench.ts` 1k/10k/100k before/after; no regression at 1k or 100k.

### Task 3: Multi-host embed threads; docs

**Files:** `deploy/compose/load/run-multihost.sh`, `deploy/compose/load/README.md`,
`docs/knowledge-server-operations.md`, `docs/knowledge-server.md` (Limits),
`src/knowledge/server/HA.md`, master plan follow-up, `.sentinal/rules/sentinal-knowledge-server.md`.
**Verify:** `bash -n` and shellcheck (if installed) on the script.

### Task 4: Verify

Full suite (with and without `SENTINAL_TEST_PG_URL`), typecheck ×2, eslint, prettier. The
dedicated-hardware run needs the user's hosts; its numbers go into this plan and the operations
guide before the follow-up is marked done.
