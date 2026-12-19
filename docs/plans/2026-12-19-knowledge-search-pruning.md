# Knowledge Server Search Pruning Implementation Plan

Created: 2026-12-19
Status: VERIFIED
Approved: Yes
Iterations: 2
Worktree: No
Type: Feature

## Summary

**Goal:** Bring knowledge-server search latency toward the master plan's SLOs without changing
retrieval quality. Targets: ≤ 10k rows p50 ≤ 30 ms and p95 ≤ 80 ms; 100k rows p95 ≤ 150 ms.

**Architecture:** Profiling (Task 1, `## Baseline`) showed that the full-text branch is slow for
four reasons, and that a project-scoped index does not help. The common query word matches most
rows, so the planner seq-scans either way. Revised plan (user decision 2026-12-19, after the
baseline):

1. **Statistics maintained on write.** N and avgdl come from `projects`, kept exact by triggers.
   This removes the per-query `st` scan (5 ms at 10k, ~35 ms at 100k).
2. **`work_mem` for the search transaction**, so the pass-1 sort no longer spills to disk at 100k.
3. **Cheaper tf rescoring**, with identical results. Today the tf subquery runs twice per pool
   row and term (~16 ms at 10k, ~36 ms at 100k).
4. **Exact-df MaxScore pruning for large projects**: ~50% of the fts branch at 100k, never
   accepted at ≤ 10k.

Every change keeps the candidate lists identical, except (1): there the statistics count all of
the project's rows, not only the caller's visible ones (accepted, judged by the eval gate). Then
the eval gate and the load suite run again (isolated cpusets, as Phase 7). The run also
re-measures write ack and embedding lag with the `EMBED_THREADS=2` default.

**Tech Stack:** Postgres 17 + pgvector (`pgvector/pgvector:pg17`), Bun.SQL, k6 (load), `bun:test` `*.pg.test.ts`.

## Scope

### In Scope

- A profiling bench (`search-explain.bench.ts`) and the baseline (done, `## Baseline`).
- Server schema migration **V3**: `projects.tsv_len_sum` and `projects.tsv_rows`, maintained by
  triggers, plus a backfill. No index change, no new extension.
- `search-sql.ts`:
  - corpus statistics read from `projects`, replacing the per-query `st` CTE;
  - `SET LOCAL work_mem` in the search transaction (configurable);
  - a single-pass tf rescoring;
  - exact-df MaxScore pruning with an exactness check and a full-query fallback, only for
    projects above a row threshold;
  - a `forcePrune` test knob next to the existing `forcePlan`.
- Eval gate, synthetic and private (local only, metrics never committed), plus the load re-run on
  isolated cpusets. Update the ops guide's load results, the client guide's Limits, the master
  plan's Deferred follow-ups and `HA.md`.

### Out of Scope

- Changing any SLO target, the ranking formula (BM25 parameters, `BM25_POOL_FACTOR`, RRF,
  freshness, entity mode), or the protocol.
- Composite `btree_gin` indexes (measured: no gain) and vector-side tuning (measured: vector only
  is 16.7 ms p50 at 10k, under the 20 ms threshold).
- Dedicated-hardware measurement (stays open, user decision 2026-12-19).
- The other deferred follow-ups: HNSW filtered candidates, session recall, usage endpoint,
  writable-namespace listing, OIDC allow-list.
- Client/sidecar changes.

## Context for Implementer

- **Search SQL:** `src/knowledge/server/storage/pg/search-sql.ts`. `buildCandidateSql` builds ONE
  statement with a `vec` branch (exact or HNSW) and an `fts` branch.
  - The fts branch is two-pass BM25 (`hit` → `m` → `st` → `w` → `pool` → tf rescoring), with
    `BM25_POOL_FACTOR = 20` and k1 = 1.2, b = .75.
  - Ties: score DESC, `created_at` ASC, `id` ASC. Scores are rounded to 1e-9.
  - `searchCandidates` runs it in `withScope` (RLS: tenant + subject set per transaction).
  - Fusion happens in `src/knowledge/server/search/pipeline.ts` (`rrf()`, ranks only), with
    per-stage histograms (`searchStage`: embed / db / rank).
- **Filters:** every branch filters `observations o` with `FILTER_O`: project, visibility `VIS_O`,
  types, author, validity `VALID_O` (`reads.ts:15-18`). There is deliberately **no shared base
  CTE**: it was materialized and cost 2 s at 100k (comment at `search-sql.ts:33-37`).
- **Schema:** `src/knowledge/server/storage/pg/schema.ts` (V1), `schema-v2.ts` (V2), and the
  `MIGRATIONS` list at `schema.ts:219-221`.
  - `runMigrations` (`migrate.ts`) runs every pending migration in **one transaction** under an
    advisory lock, as the **owner** role.
  - The app role is `NOSUPERUSER NOBYPASSRLS`. RLS is on for `RLS_TABLES`.
  - `tsv_simple` / `tsv_en` are generated columns over `title || content || ident_text`.
- **Project counters:** `projects.row_count` and `generation` are bumped by `bumpProject(tx,
  projectId, rowDelta)` (`projects.ts:102`), called by every write site:
  - `observations.ts` create / update / delete;
  - `purge.ts`, `maintenance.ts`, `team.ts`, `specs.ts`, `admin.ts`.

  Rows never change `project_id`: aliases only redirect requests (`admin.ts:183`). Not every
  UPDATE goes through `bumpProject`: `markUsed` (`observations.ts:186`, read path) and decay
  (`maintenance.ts:72`) do not.
- **Bench:** `src/knowledge/server/bench/search-explain.bench.ts` against the `phase-prune-pg`
  container (cpuset 0-2, port 55433, seeded by `tests/load/seed.ts`). Re-run it after each of
  Tasks 3–5 and record the numbers. The container stays until Task 7.
- **Load suite:**
  - `tests/load/` (k6; `seed.ts` makes 1k/10k/100k projects; queries are two topic words plus
    **one common word**, `seed.ts:130`).
  - `deploy/compose/load/run.sh` runs it on cpusets. Phase 7 results and the method are in
    `docs/knowledge-server-operations.md` "Load results (Phase 7)".
- **Eval gate:** `src/knowledge/server/eval/server-eval.pg.e2e.ts` (opt-in:
  `SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1`).
  - The gate is per query set A–D: the paired-bootstrap CI of nDCG@10 (server − local-sidecar)
    has hi ≥ 0.
  - `SENTINAL_EVAL_COMPONENT=fts` evaluates the keyword list alone.
  - The private corpus `.sentinal/spike-embed-2026-12-18/evalset.json` is **git-ignored**. Print
    its metrics only, and never commit queries or output.
  - Phase 4 numbers to compare against are in
    `docs/plans/2026-12-18-distributed-knowledge-server-phase-4.md`.
- **Pg tests:** `*.pg.test.ts` run only with `SENTINAL_TEST_PG_URL` (CI sets it; harness
  `src/knowledge/server/testing/pg-harness.ts`).
- **Gotchas:**
  - ⛔ the `Bun.SQL` rule (`src/knowledge/server/HA.md`): no plain pooled queries on request
    paths; everything goes through `withScope` / `sql.begin`.
  - `work_mem` applies per sort/hash node per connection. Use `set_config('work_mem', …, true)`
    (transaction-local) inside `withScope`, never a session `SET`: pooled connections are shared.

## Assumptions

- Statistics (N, avgdl) over all rows of the project — not only the caller's visible, valid,
  type/author-filtered rows — do not move the eval gate. Supported by the private share being
  small in the eval corpora. Task 3; the eval gate in Task 6 decides.
- The pass-1 spill at 100k (4.4 MB on disk) fits in memory with `work_mem` ≤ 32 MB. Supported by
  in-memory sorts needing a few times the on-disk size. Task 3 measures it.
- One `unnest` of the tsvector per pool row gives the same tf as today's per-term subquery, and
  summing in a fixed term order keeps scores equal to 1e-9. Task 4's equivalence test decides.
- Exact-df pruning keeps the ~50% saving measured at 100k once implemented in one statement
  (bench: per-term counts in separate statements). Task 5 measures it.

## Testing Strategy

- **Unit:** SQL-building functions (`buildCandidateSql` variants, pruning parameters, the exactness
  bound) in `search-sql.test.ts` (new, no database).
- **Pg (CI):**
  - `schema-v3.pg.test.ts`: backfill, triggers after every write path, no lock on read paths;
  - `search-sql.pg.test.ts`: stats from `projects`, `work_mem` applied;
  - `search-rescore.pg.test.ts`: the new rescoring returns exactly what a reference copy of
    today's statement returns, over 200+ generated queries;
  - `search-prune.pg.test.ts`: pruned and unpruned (`forcePrune: false`) fts lists are identical
    for 200+ generated queries across visibility, type and author filters; the fallback fires
    when the bound fails.
- **Eval (local, opt-in):** synthetic and private corpora, full hybrid and `COMPONENT=fts`.
- **Load (local, cpusets):** the full `deploy/compose/load/run.sh`, before (Task 1) and after
  (Task 7).

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| Stats trigger adds write latency or read-path lock waits | Medium | Write-ack SLO; contention | INSERT/DELETE use statement triggers; UPDATE uses a **row-level** trigger `AFTER UPDATE OF title, content, ident_text … WHEN (length(OLD.tsv_simple) IS DISTINCT FROM length(NEW.tsv_simple))`, so `markUsed` and decay never touch `projects`. pg test for no blocking; write ack measured in Task 7 |
| Backfill blocks writes during the upgrade | Low | Short write pause | One aggregate `UPDATE projects` (no index build); time measured on the 100k seed and put in the operator guide's upgrade note |
| Higher `work_mem` raises peak memory | Low | Postgres OOM under load | Transaction-local, search only, configurable (`SEARCH_WORK_MEM`); smallest value that removes the spill; documented with the API pool size |
| Rescoring rewrite changes scores in the last bits | Medium | Tie order changes | Fixed summation order; reference-copy equivalence test over 200+ queries |
| Pruning changes results | Low | Quality | Exactness check + full-query fallback; equivalence pg test; eval gate |

## Pre-Mortem

_Assume this plan failed. Most likely internal reasons:_

1. **The single-statement pruned path loses the saving.** The planner materializes or re-scans
   differently from the bench's separate statements. (Task 5.) → Trigger: the bench after Task 5
   shows < 30% fts saving at 100k. Keep pruning off by default (`PRUNE_MIN_ROWS` = ∞), report the
   numbers, and continue with Tasks 6–7.
2. **The 10k target stays out of reach.** Statistics, `work_mem` and rescoring save at most ~20 ms
   at 10k, and pruning never applies there. (Tasks 3–4, 7.) → Trigger: the bench after Task 4
   shows the 10k fts branch > 30 ms p50. Report it in Task 7 and keep the follow-up open with the
   numbers. Anything further (a smaller pool, dropping common terms) changes results and needs
   the user.
3. **The rescoring rewrite is not exactly equal.** (Task 4.) → Trigger: the equivalence test
   fails on ordering at 1e-9. Fix the summation order; if that is impossible, stop and report.

## Baseline

Task 1, 2026-12-19. Bench `src/knowledge/server/bench/search-explain.bench.ts`: Postgres
`pgvector/pgvector:pg17` with default settings on cpuset 0-2, load seed (111k rows, three
projects), 30 load queries per size after a warm-up pass, single connection, one query at a
time. Times are database time only, in ms, p50/p95.

| Rows | full | fts only | vector only | `hit` | `hit`+`m` | `st` | exact df, all terms | pruned pass 1 | prune accepted |
| ---- | ---- | -------- | ----------- | ----- | --------- | ---- | ------------------- | ------------- | -------------- |
| 1k   | 19.8/24.5 | 18.1/19.5 | 3.7/5.4 | 1.2/3.7 | 4.2/11.6 | 1.1/5.5 | 3.2/6.5 | 1.4/2.8 | 0/30 |
| 10k  | 59.4/66 | 45.5/47.2 | 16.7/19.4 | 6.6/7.7 | 15.5/21.4 | 5/8.7 | 16/21.1 | 7/9.9 | 0/30 |
| 100k | 405.5/448.9 | 353.3/374.4 | 11.9/14.7 (HNSW) | 34.7/38.2 | 124.5/237.5 | 30.9/33.4 | 96.6/104.4 | 37.7/45.9 | 30/30 |

**Composite `btree_gin` indexes:** no gain (100k fts 354 ms, 10k fts 46.7 ms). The load
queries' common word matches ~67% of a project's rows, so the planner seq-scans either way.
Assumption 1 is **refuted**.

**`EXPLAIN ANALYZE`, fts branch (one load query):**

- **1k (17.7 ms):** pass-2 tf rescoring (the `unnest(tsv)` subplans per pool row) takes ~10.5 ms.
  Matching and df take ~4 ms.
- **10k (50.6 ms):** `m` + df ~18 ms, `st` 5 ms, pass-1 sort/group ~7 ms, pass-2 rescoring of
  1,000 rows ~16 ms.
- **100k (~350 ms):** `m` is a parallel seq scan (68.9k rows), and df re-reads it, ~160 ms
  together. `st` is a seq scan, ~39 ms. The pass-1 sort spills to disk (`external merge`, 4.4 MB,
  default `work_mem`), ~55 ms. Rescoring 1,000 rows, ~36 ms.

**Pre-Mortem 1 fired:** `hit` + `st` is 19% of the fts branch at 100k (< 30%).

**Pruning go/no-go:** at 100k every query passed the exactness check. The projected pruned path is
df ~97 + pass 1 ~38 + rescoring ~36 ≈ 170 ms against 353 ms, a ~50% saving (go). At 1k and 10k
no query passed, because the rare terms match fewer rows than the 1,000-row pool (127 at 10k), so
there is no saving there.

**Load-suite baseline** (`deploy/compose/load/run.sh`, defaults, same cpusets as Phase 7,
unchanged search code; k6 latencies in ms, p50/p95):

| Run / requests                    | p50   | p95    | Target            |
| --------------------------------- | ----- | ------ | ----------------- |
| search, 1k                        | 29.9  | 39.1   | 30 / 80 — pass    |
| search, 10k                       | 104.0 | 677.2  | 30 / 80 — FAIL    |
| search, 100k                      | 132.8 | 13,978 | p95 150 — FAIL    |
| search db stage (server)          | 57.4  | 2,432  | —                 |
| mixed-split, write ack            | 17.7  | 323.2  | p95 50 — FAIL     |
| mixed-all, write ack              | 17.7  | 1,205  | p95 50 — FAIL     |
| mixed-split, embedding lag        | 15,295 | 28,561 | p95 2,000 — FAIL |
| mixed-all, embedding lag          | 38.1  | 7,910  | p95 2,000 — FAIL  |
| session / session 304             | 67.3 / 3.0 | 85.4 / 5.1 | pass         |

Under concurrency the database stage queues behind the 100k searches (p99 14.4 s), so the
10k and write-ack tails follow the 100k cost.

**Vector side:** vector only at 10k is 16.7 ms p50, under 20 ms, so it is not needed.

### After Task 3 (statistics from `projects`, `work_mem`)

Same bench and database, V3 applied (backfill of 111k rows: 152 ms). `EXPLAIN ANALYZE` of the full
statement at 100k (HNSW), five runs each, execution time in ms:

| `work_mem`     | runs                    | pass-1 spill               |
| -------------- | ----------------------- | -------------------------- |
| default (4 MB) | 300, 282, 292, 291, 281 | sort, 4.4 MB to disk       |
| 8 MB           | 288, 281, 300, 283, 276 | none                       |
| 16 MB          | 298, 292, 292, 292, 298 | hash aggregate, 7 MB spill |
| 32 / 64 MB     | 291–311 / 294–308       | hash aggregate spills      |

- Removing the `st` scan took the 100k fts work from ~350 to ~290 ms. `work_mem` gains nothing
  measurable: the pass-1 time is score computation, not the spill. The default is 8 MB, the
  smallest value without a spill.
- 10k: full 59 → 63–66 ms p50 in the bench, within its run-to-run noise (the `st` share there
  was 5 ms).
- Eval quick check (`SENTINAL_EVAL_COMPONENT=fts`, synthetic): identical to the commit before
  Task 2 — A .307, B .998, C .955, D .053, session recall .758.
- Remaining 100k cost (one query): `m` construction + df ~140 ms, pass-1 aggregate ~85 ms,
  rescoring ~38 ms.

### After Task 4 (tf computed once per term)

`OFFSET 0` on the tf lateral (variant A). A per-row single `unnest` (variant B) was 7 ms faster
at 100k but more complex; both returned identical lists on 30 load queries at 10k and 100k.
Bench (30 queries, `work_mem` 8 MB), ms p50/p95:

| Rows | full      | fts only  | vector only |
| ---- | --------- | --------- | ----------- |
| 1k   | 14.7/15.7 | 12.7/13.7 | 3.3/4.6     |
| 10k  | 56.9/62.8 | 36.0/37.7 | 20.5/22.0   |
| 100k | 356/417   | 210/256   | 11.0/14.6   |

At 100k the bench's full statement costs more than its two branches together, while
`EXPLAIN ANALYZE` of the same statement with and without the vector branch is equal (~265–290
ms, no JIT). The bench runs the full statement first per query; the difference is not explained
yet. Task 7's load run is the measure that counts.

Today's statement returns its rows unordered (the final `SELECT` has no `ORDER BY`;
`searchCandidates` sorts in JS), so equivalence checks compare sorted `id:score` lists.

### After Task 5 (exact-df MaxScore pruning)

`searchCandidates` itself on the load database (40 load queries, `CANDIDATES` = 50, `work_mem`
8 MB, `forcePrune: false` vs the default), ms p50/p95:

| Rows | query  | unpruned  | pruned    | pruning outcome   |
| ---- | ------ | --------- | --------- | ----------------- |
| 10k  | fts    | 40.2/48.8 | 39.9/45.4 | not tried (< 30k) |
| 10k  | hybrid | 61.8/69.2 | 62.0/72.8 | not tried         |
| 100k | fts    | 353/692   | 95.7/144  | 40/40 accepted    |
| 100k | hybrid | 359/368   | 106/114   | 40/40 accepted    |

Keyword lists identical on all 160 runs. The first implementation counted df with a correlated
subquery per term: 662 ms for three terms (each re-read the project), which made pruning 2×
slower. One pass over the rows matching any term, with `count(*) FILTER` per term, takes 40 ms
and returns the same counts. Pre-Mortem 1 did not fire (saving ~70% of the database time at
100k).

## Eval

Task 6, 2026-12-19, Postgres 17 + pgvector, gte-small q8. nDCG@10 per query set, before
(`d1d58e5`, the commit before Task 2) and after (Task 5): **identical to four decimals on both
corpora**, and equal to the Phase 4 record. Paired-bootstrap 95% CI of server − local-sidecar:

| Set | Synthetic server | CI             | Private server | CI             |
| --- | ---------------- | -------------- | -------------- | -------------- |
| A   | .540             | [+.007, +.109] | .944           | [−.025, +.023] |
| B   | .998             | [+.001, +.017] | .724           | [−.092, +.043] |
| C   | .959             | [−.003, +.008] | .914           | [−.019, +.024] |
| D   | .325             | [+.014, +.148] | .590           | [−.088, +.053] |

Session recall: synthetic .758, private .884 (unchanged). Gate: every CI's upper bound ≥ 0 —
**pass** on both. The eval projects are far below `PRUNE_MIN_ROWS`, so pruning does not run
there; its equivalence is covered by `search-prune.pg.test.ts`. The keyword-only check
(`SENTINAL_EVAL_COMPONENT=fts`, synthetic) is unchanged as well. Private corpus: aggregate
numbers only. The process exits 133 after the verdict on both commits (documented in
`tests/eval/README.md`).

## Load re-measure

Task 7, 2026-12-19, `deploy/compose/load/run.sh`, same cpusets as Task 1's baseline run
(isolated cpusets on one host, 10-vCPU Docker VM, not dedicated hardware), `EMBED_THREADS=2`.
k6 latencies in ms:

| Measure (target)                                      | Before (same day, same cpusets)            | After                                     | Verdict |
| ----------------------------------------------------- | ------------------------------------------ | ----------------------------------------- | ------- |
| Search 1k — p50 ≤ 30 ms, p95 ≤ 80 ms                  | p50 29.9 / p95 39.1                        | p50 25.6 / p95 30.2                       | PASS    |
| Search 10k — p50 ≤ 30 ms, p95 ≤ 80 ms                 | p50 104 / p95 677                          | p50 73.7 / p95 170                        | FAIL    |
| Search 100k — p95 ≤ 150 ms                            | p95 13,978; **757 searches (23%) failed with HTTP 500** | p95 10,842; no failed request   | FAIL    |
| Write ack, search+write burst — p95 ≤ 50 ms           | split 323, combined 1,205                  | split 26.0, combined 35.6                 | PASS    |
| Embedding lag, search+write burst — p95 ≤ 2 s         | split 28.6 s, combined 7.9 s               | split 28.2 s, combined 84 ms              | FAIL (split) |
| Session context — p95 ≤ 200 ms / 304 ≤ 20 ms          | 85.4 / 5.1                                 | 54.5 / 3.6                                | PASS    |

The baseline's 100k p50 (133 ms) is not comparable: 757 of its searches failed fast with
HTTP 500 (server `status="500"` counters), none did after. Server side, the search phase
completed 399 100k searches (73 before) at a mean db time of 2.8 s (6.7 s); pruning kept 385
(+387 on the second replica's scrape) and fell back 14–17 times. Targets still missed for 10k
and 100k: the follow-up stays open in the master plan with these numbers.

## Execution Waves

All sequential: every task changes the same search path, and each re-runs the bench.

**Wave 1** — Task 1 (profile + baseline)
**Wave 2** — Task 2 (migration V3: maintained length statistics)
**Wave 3** — Task 3 (statistics + `work_mem` in the search SQL)
**Wave 4** — Task 4 (single-pass tf rescoring)
**Wave 5** — Task 5 (exact-df MaxScore pruning, large projects)
**Wave 6** — Task 6 (eval gate)
**Wave 7** — Task 7 (load re-measure + docs)

## Goal Verification

### Truths

1. `src/knowledge/server/storage/pg/schema-v3.ts` adds `tsv_len_sum` and `tsv_rows` to `projects` with their triggers; `LATEST_VERSION` is 3.
2. `buildCandidateSql` output no longer contains `avg(length(o.tsv_simple))` (the per-query `st` scan) — asserted in `search-sql.test.ts`.
3. `searchCandidates` sets `work_mem` transaction-locally — asserted in `search-sql.pg.test.ts` (`current_setting('work_mem')` inside the scope).
4. `search-rescore.pg.test.ts` and `search-prune.pg.test.ts` (with `SENTINAL_TEST_PG_URL`) pass, each over ≥ 200 generated queries.
5. The eval gate (`SENTINAL_EVAL_SERVER=1 … server-eval.pg.e2e.ts`) passes on the synthetic corpus; the private corpus result is reported (not committed) with every set's CI hi ≥ 0.
6. `docs/knowledge-server-operations.md` "Load results" has a dated table with the new search, write-ack and embedding-lag numbers against the unchanged targets, labelled "isolated cpusets on one host".

### Artifacts

| Artifact | Provides | Exports |
|---|---|---|
| `src/knowledge/server/bench/search-explain.bench.ts` | Profiling bench (branches, CTEs, df cost, pruned pass) | CLI entry |
| `src/knowledge/server/storage/pg/schema-v3.ts` | Migration V3 (stats columns, triggers, backfill) | `v3Sql` |
| `src/knowledge/server/storage/pg/search-sql.ts` | Stats from `projects`, `work_mem`, rescoring, pruning | `buildCandidateSql`, `searchCandidates`, `PRUNE_*` constants |
| `src/knowledge/server/storage/pg/search-prune.pg.test.ts` | Equivalence + fallback tests | — |
| `docs/knowledge-server-operations.md` | New load results, upgrade note, `SEARCH_WORK_MEM` | — |

### Key Links

| From | To | Via | Pattern |
|---|---|---|---|
| `schema.ts` | `schema-v3.ts` | MIGRATIONS entry | `version: 3` |
| `search-sql.ts` | `projects.tsv_len_sum` | corpus stats | `tsv_len_sum` |
| `search-sql.ts` | `config.ts` | search `work_mem` | `SEARCH_WORK_MEM` |

## Progress Tracking

- [x] Task 1: Profile the search SQL and record a baseline (Wave 1)
- [x] Task 2: Migration V3 — maintained length statistics (Wave 2)
- [x] Task 3: Statistics from `projects` + search `work_mem` (Wave 3)
- [x] Task 4: Single-pass tf rescoring with identical results (Wave 4)
- [x] Task 5: Exact-df MaxScore pruning for large projects (Wave 5)
- [x] Task 6: Eval gate, synthetic + private (Wave 6)
- [x] Task 7: Load re-measure (search, write ack, embedding lag) + docs (Wave 7)
      **Total Tasks:** 7 | **Completed:** 7 | **Remaining:** 0

## Implementation Tasks

### Task 1: Profile the search SQL and record a baseline

**Objective:** Measure where the database stage spends its time for the load queries at 1k/10k/100k rows, before changing anything.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/server/bench/search-explain.bench.ts` (bench script, like `embed-load.bench.ts`; excluded from `bun test` by name)
- Modify: this plan (`## Baseline`)

**Key Decisions / Notes:**

- Seeded `phase-prune-pg` (cpuset 0-2, default Postgres settings like the compose stack); the
  bench measures full / fts / vector branches, the CTE parts, exact filtered df, and a pruned
  pass 1 with the exactness check. `--variant composite` measured the `btree_gin` alternative.
- Run one load baseline: `deploy/compose/load/run.sh` with defaults (`EMBED_THREADS=2` is the
  compose default), output under `$TMPDIR`. Stop `phase-prune-pg` while it runs (same cpuset).

**Definition of Done:**

- [x] `## Baseline`: branches, CTE shares, df cost, composite vs global, pruning go/no-go, Task 5 decision
- [x] Contradicted assumptions reported; user chose the revised plan (2026-12-19)
- [x] Load-suite baseline table in `## Baseline`

**Verify:**

- `bun src/knowledge/server/bench/search-explain.bench.ts --help` exits 0

### Task 2: Migration V3 — maintained length statistics

**Objective:** `projects.tsv_len_sum` and `projects.tsv_rows`, kept exact by triggers.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/knowledge/server/storage/pg/schema-v3.ts`, `src/knowledge/server/storage/pg/schema-v3.pg.test.ts`
- Modify: `src/knowledge/server/storage/pg/schema.ts` (MIGRATIONS), `docs/knowledge-server-operations.md` (upgrade note)

**Key Decisions / Notes:**

- V3 SQL, in this order:
  1. `ALTER TABLE projects ADD COLUMN tsv_len_sum bigint NOT NULL DEFAULT 0, ADD COLUMN tsv_rows bigint NOT NULL DEFAULT 0`;
  2. a backfill of both (`sum(length(tsv_simple))`, `count(*)`) per `(tenant_id, project_id)`;
  3. the trigger function(s) and triggers.
- `tsv_rows` is the trigger's own row count, so avgdl never mixes a trigger-kept sum with the
  hand-maintained `row_count`.
- **Triggers.**
  - **INSERT / DELETE:** statement-level triggers with transition tables. They aggregate
    `sum(length(tsv_simple))` and `count(*)` per project, and update `projects` in
    `(tenant_id, project_id)` order (a plpgsql loop over the ordered aggregate).
  - **UPDATE:** a row-level trigger, `AFTER UPDATE OF title, content, ident_text ON observations
    FOR EACH ROW WHEN (length(OLD.tsv_simple) IS DISTINCT FROM length(NEW.tsv_simple))`. It
    applies the length delta. `use_count`, `quality_score`, visibility and validity updates never
    fire it, so the read path takes no `projects` lock.
  - Plain invoker rights: the app role already updates `projects`, and the RLS tenant settings
    are present in every `withScope` transaction. Check the embed role's scope too, in case the
    embed queue ever updates `observations` text columns.
- Tests (pg): V2 → V3 on a database with rows across two tenants:
  - the backfill is exact;
  - `tsv_len_sum` / `tsv_rows` equal `sum(length(tsv_simple))` / `count(*)` after
    `createObservation`, update, delete, purge, maintain prune and decay, promote, `markUsed` and
    an alias add (using the storage API, not raw SQL);
  - concurrent `getObservations(markUsed)` on one project, while a write transaction holds the
    projects row, does not block (statement timeout 1 s).
- Measure the backfill on the 100k seed (a copy database) and put the figure in the operator
  guide's upgrade note.

**Definition of Done:**

- [x] `bun test src/knowledge/server/storage/pg/` (with `SENTINAL_TEST_PG_URL`) passes, including `schema-v3.pg.test.ts`
- [x] `LATEST_VERSION` is 3; `migrate.pg.test.ts` still passes
- [x] Operator guide: upgrade note with the measured backfill time

**Verify:**

- `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/schema-v3.pg.test.ts`

### Task 3: Statistics from `projects` + search `work_mem`

**Objective:** Remove the per-query `st` scan, and stop the pass-1 sort spilling to disk.
**Dependencies:** Task 2
**Wave:** 3

**Files:**

- Create: `src/knowledge/server/storage/pg/search-sql.test.ts` (SQL-shape unit tests, no DB)
- Modify: `src/knowledge/server/storage/pg/search-sql.ts`, `src/knowledge/server/storage/pg/search-sql.pg.test.ts`, `src/knowledge/server/config.ts` (+ its test), `docs/knowledge-server-operations.md` (config table)

**Key Decisions / Notes:**

- `st` becomes:
  `SELECT greatest(p.tsv_rows, 1)::float8 AS n, greatest(p.tsv_len_sum::float8 / greatest(p.tsv_rows, 1), 1) AS avgdl FROM projects p WHERE p.project_id = $1`.
  RLS supplies the tenant.
- The df per term stays computed over the visible hits (unchanged), so only N and avgdl change.
- `SEARCH_WORK_MEM` (config, default chosen from the bench: the smallest of 8/16/32 MB that
  removes the `external merge` at 100k; `0` = leave the server default). `searchCandidates` runs
  `SELECT set_config('work_mem', $1, true)` in the same `withScope` transaction before the
  statement; follow how `hnswSettings` is applied.
- pg tests:
  - fts candidate lists are unchanged when every row is team-visible and valid **and the query
    has no type or author filter** (today's `st` applies all of `FILTER_O`, so the stats are
    identical only then);
  - `current_setting('work_mem')` inside the scope equals the configured value, and is back to
    the default on the next transaction of the same connection.
- Bench re-run; record numbers in `## Baseline` (a "Task 3" row).

**Definition of Done:**

- [x] `search-sql.test.ts`: the fts SQL contains `tsv_len_sum` and no `avg(length(`
- [x] `search-sql.pg.test.ts` passes; the eval quick check (`SENTINAL_EVAL_COMPONENT=fts`, synthetic) is unchanged or within CI
- [x] Bench: no `external merge` at 100k; `st` gone; numbers recorded

**Verify:**

- `bun test src/knowledge/server/storage/pg/search-sql.test.ts src/knowledge/server/config.test.ts`; `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/search-sql.pg.test.ts`

### Task 4: Single-pass tf rescoring with identical results

**Objective:** Pass 2 reads each pool row's tsvector once, instead of running the tf subquery twice per term.
**Dependencies:** Task 3
**Wave:** 4

**Files:**

- Create: `src/knowledge/server/storage/pg/search-rescore.pg.test.ts`
- Modify: `src/knowledge/server/storage/pg/search-sql.ts`, `src/knowledge/server/storage/pg/search-sql.test.ts`

**Key Decisions / Notes:**

- Today: `CROSS JOIN LATERAL unnest(p.ts, p.idfs)` and, per term, a scalar subquery over
  `unnest(o.tsv_simple)`. `tf.tf` appears twice in the sum, and the `EXPLAIN` shows two `unnest`
  scans (`u`, `u_1`) per pool row and term.
- New: per pool row, one lateral
  `SELECT u.lexeme, array_length(u.positions, 1) FROM unnest(o.tsv_simple) u WHERE u.lexeme = ANY(p.ts)`,
  left-joined to the row's terms. tf = coalesce(…, 1) as today (a term matched only through its
  English form has tf 1).
- Sum the contributions in the same term order as today (the order of `p.ts`), or prove the
  1e-9 rounding absorbs the difference. The test decides.
- Equivalence test: the test keeps a **reference copy** of today's fts statement. Over a
  generated corpus (Zipf vocabulary, ~3k rows, repeated terms so tf > 1, private/invalid rows)
  and 200+ queries, the new and reference statements return identical `(id, r)` lists.
- Bench re-run; record numbers.

**Definition of Done:**

- [x] `search-rescore.pg.test.ts` passes over ≥ 200 queries
- [x] `search-sql.pg.test.ts` still passes
- [x] Bench: rescoring share recorded (before/after)

**Verify:**

- `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/search-rescore.pg.test.ts src/knowledge/server/storage/pg/search-sql.pg.test.ts`

### Task 5: Exact-df MaxScore pruning for large projects

**Objective:** At large projects, very common terms stop driving the match set. The fts candidates stay identical to the unpruned query whenever the exactness check passes; otherwise the query falls back to the full one.
**Dependencies:** Task 4
**Wave:** 5

**Files:**

- Create: `src/knowledge/server/storage/pg/search-prune.pg.test.ts`
- Modify: `src/knowledge/server/storage/pg/search-sql.ts` (split a `search-prune.ts` out if `search-sql.ts` would pass 400 lines), `src/knowledge/server/storage/types.ts` (`forcePrune?: boolean` on `CandidateQuery`, test-only like `forcePlan`), `src/knowledge/server/storage/pg/search-sql.test.ts`

**Key Decisions / Notes:**

- **Only for large projects:** pruning is tried when `projects.tsv_rows ≥ PRUNE_MIN_ROWS`
  (default 30,000, like `VECTOR_EXACT_MAX_ROWS`). At 1k/10k no load query passed the check (the
  rare terms match fewer rows than the 1,000-row pool), so the df pre-step would be pure cost.
- **Step A (exact df):** one statement computes each term's **exact** df with the same filters
  (`FILTER_O`) and match (simple-or-English form) as today's `hit`/`m`.
  - A term is *common* when df/N > `PRUNE_DF_RATIO` (default .05, the bench's value: 30/30
    accepted at 100k).
  - When the query has no rare term, no common term, or ≤ 1 term, run today's statement.
  - df is never estimated or capped: any estimate changes scores.
- **Step B (pruned pass 1):** `hit` matches only the rare terms. Common terms still join `m`, so
  pool rows matching them are scored, using the exact df from step A and today's pass-1 formula.
- **Exactness bound:** a row matching only common terms has a pass-1 score of at most
  `UB = Σ_common idf(t) × 2.2 / (1 + 1.2 × .25)`.
  - `idf` is exact, from step A.
  - The `.25` is the length-normalization minimum (b = .75, document length ≥ 0).
- **The check:**
  - The pruned pool must be full: `limit × BM25_POOL_FACTOR` rows.
  - Its lowest pass-1 score must be **strictly** greater than `UB + 1e-9`. An excluded row that
    ties would be older-first and sort ahead of the pool's last row, and scores are rounded to
    1e-9.
  - When the check holds, no excluded row could have entered the pool, so the pool and the
    rescored top `limit` are identical to the unpruned statement's.
- **Fallback:** if the check fails, run today's full statement. Implement it as statements inside
  the same `withScope` transaction (df, pruned, full only when needed); never on a pooled
  connection.
- Metrics: count pruned / fallback queries (`searchStage` label `prune: hit|fallback|off`, or a new
  counter — follow `ServerMetrics`).
- **Equivalence pg test:**
  - Generate a skewed corpus: Zipf vocabulary, 5k rows, plus private rows of two authors, invalid
    rows and two types. Set `PRUNE_MIN_ROWS` low for the test.
  - Run 200+ generated queries of 2–5 terms (a mix of rare and common), each with filters.
  - Assert `forcePrune: true` (with fallback) gives exactly the `forcePrune: false` fts list (ids
    and order).
  - Assert a pruned-and-accepted path was taken for ≥ 30% of the queries, so the test cannot pass
    by always falling back.

**Definition of Done:**

- [x] `search-prune.pg.test.ts` equivalence over ≥ 200 queries passes; the accepted-prune share is asserted
- [x] Fallback path covered (a query whose bound fails)
- [x] Bench re-run on the 100k seed: fts p50/p95 and fallback rate recorded (Pre-Mortem 1 check)
- [x] `search-sql.ts` ≤ 400 lines (split if needed)

**Verify:**

- `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/search-prune.pg.test.ts`

### Task 6: Eval gate, synthetic + private

**Objective:** Prove retrieval quality is unchanged.
**Dependencies:** Task 5
**Wave:** 6

**Files:**

- Modify: this plan (`## Eval` section — synthetic numbers; private numbers as aggregate CIs only, no queries)

**Key Decisions / Notes:**

- Runs:
  - `SENTINAL_EVAL_SERVER=1`, synthetic (the CI corpus) and private
    (`SENTINAL_EVAL_CORPUS=.sentinal/spike-embed-2026-12-18/evalset.json`);
  - full hybrid, plus `SENTINAL_EVAL_COMPONENT=fts`.
- Compare with Phase 4's numbers. The gate: every set's CI hi ≥ 0 against local-sidecar.
- A private-corpus regression beyond the Phase 4 CI is **reported to the user**, not tuned away
  (no tuning on the private corpus).

**Definition of Done:**

- [x] Synthetic gate passes; private gate passes or is escalated
- [x] `## Eval` section filled; `git diff` contains no private query text (scan as in the master plan's merge procedure)

**Verify:**

- `SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1 bun test ./src/knowledge/server/eval/server-eval.pg.e2e.ts`

### Task 7: Load re-measure + docs

**Objective:** Re-run the load suite on isolated cpusets. Record search, write ack and embedding lag against the unchanged targets, and update the docs.
**Dependencies:** Task 6
**Wave:** 7

**Files:**

- Modify: `docs/knowledge-server-operations.md` (Load results: new dated section; keep Phase 7's for comparison), `docs/knowledge-server.md` (Limits), `docs/plans/2026-12-18-distributed-knowledge-server.md` (Deferred follow-ups: mark search pruning and write-ack re-measure done or update them), `src/knowledge/server/HA.md` (search notes), `.sentinal/rules/sentinal-knowledge-server.md` (search section: stats trigger, `SEARCH_WORK_MEM`, rescoring, pruning)

**Key Decisions / Notes:**

- Run `deploy/compose/load/run.sh` with defaults, the same cpusets as Phase 7 and
  `EMBED_THREADS=2`, and compare with Task 1's baseline run.
- Label the results "isolated cpusets on one host (10-vCPU Docker VM), not dedicated hardware".
- If a target is still missed, say so plainly and keep the follow-up open, with the new numbers.
- Clean up only the load project's resources (`down -v` of its own compose project).

**Definition of Done:**

- [x] New "Load results" table with search 1k/10k/100k, write ack (split/combined), embedding lag, each with verdict
- [x] Docs and master-plan follow-ups updated to match the numbers
- [x] `bun test` full suite passes; typecheck, plugin typecheck, eslint, prettier clean

**Verify:**

- `bun test`; `bun run typecheck && bun run typecheck:plugin && bun run lint && bun run format:check`

## Verification

2026-12-19. Code review (spec-reviewer): no must_fix; compliance and quality high; goal partial
(load targets for 10k/100k still missed, as recorded above). Fixed:

- **should_fix — snapshot drift:** the pruned statement now scores with the N its bound was
  computed from (`$14`) instead of re-reading `projects` in a later READ COMMITTED snapshot.
- df > N (drifted statistics, negative idf) skips pruning.
- `FILTER_O` lives in `search-filter.ts`, shared by the statement and the df count.
- The fallback test now requires real fallbacks (it searched one query that may have been
  accepted).

Not changed: candidate rows carry no score, so the equivalence test compares ids in order (the
frozen-reference test covers scores); pass-1 pool ties are ordered the same way in both
statements.

Checks: full `bun test` 6,555 pass / 0 fail; server tests with Postgres 467 pass; typecheck,
plugin typecheck, eslint, prettier clean. Runtime profile: server library, verified through the
Postgres tests, the eval gate and the k6 load run (no deploy).
