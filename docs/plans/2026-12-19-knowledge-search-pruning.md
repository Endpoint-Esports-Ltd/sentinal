# Knowledge Server Search Pruning Implementation Plan

Created: 2026-12-19
Status: PENDING
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature

## Summary

**Goal:** Bring knowledge-server search latency toward the master plan's SLOs without changing
retrieval quality. Targets: ≤ 10k rows p50 ≤ 30 ms and p95 ≤ 80 ms; 100k rows p95 ≤ 150 ms.

**Architecture:** Profile the search SQL on the load seed first. Then apply three changes:

1. Scope the full-text GIN indexes to the project with `btree_gin`.
2. Replace the per-query corpus statistics with statistics maintained on write.
3. Prune very common query terms MaxScore-style. An exactness check falls back to today's full
   query whenever pruning could change the top results.

Finally, re-run the eval gate and the load suite (isolated cpusets, as Phase 7). The run also
re-measures write ack and embedding lag with the `EMBED_THREADS=2` default.

**Tech Stack:** Postgres 17 + pgvector (`pgvector/pgvector:pg17`), `btree_gin`, Bun.SQL, k6 (load), `bun:test` `*.pg.test.ts`.

## Scope

### In Scope

- A profiling script and a baseline. The script runs `EXPLAIN (ANALYZE, BUFFERS)` per branch and
  per CTE on the 1k/10k/100k load seed, plus the per-term document-frequency (df) count cost.
- Server schema migration **V3**:
  - the `btree_gin` extension;
  - composite GIN indexes `(tenant_id, project_id, tsv_simple)` and `(tenant_id, project_id, tsv_en)`, replacing the global ones;
  - `projects.tsv_len_sum`, maintained by a statement-level trigger with transition tables, plus a backfill.
- `search-sql.ts`:
  - corpus statistics read from `projects`, replacing the per-query `st` CTE;
  - MaxScore pruning with an exactness check and a full-query fallback;
  - a `forcePrune` test knob next to the existing `forcePlan`.
- Vector side, **only if** profiling shows the vector branch costs > 20 ms p50 at 10k rows: retune
  `VECTOR_EXACT_MAX_ROWS` (default 30k) and/or the exact-scan query. Otherwise record "not needed"
  with the numbers.
- `btree_gin` availability everywhere the server's Postgres is created: compose init, Helm dev
  Postgres, the pg test harness, the image offline check, and the operator guide (managed Postgres).
- Eval gate, synthetic and private (local only, metrics never committed), plus the load re-run on
  isolated cpusets. Update the ops guide's load results, the client guide's Limits, the master
  plan's Deferred follow-ups and `HA.md`.

### Out of Scope

- Changing any SLO target, the ranking formula (BM25 parameters, RRF, freshness, entity mode), or
  the protocol.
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
  - GIN indexes are global today (`schema.ts:166-167`).
- **Project counters:** `projects.row_count` and `generation` are bumped by `bumpProject(tx,
  projectId, rowDelta)` (`projects.ts:102`), called by every write site:
  - `observations.ts` create / update / delete;
  - `purge.ts`, `maintenance.ts`, `team.ts`, `specs.ts`, `admin.ts`.

  Rows never change `project_id`: aliases only redirect requests (`admin.ts:183`).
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
  `src/knowledge/server/testing/pg-harness.ts`, which creates extensions as superuser at :83).
- **Gotchas:**
  - ⛔ the `Bun.SQL` rule (`src/knowledge/server/HA.md`): no plain pooled queries on request
    paths; everything goes through `withScope` / `sql.begin`.
  - `btree_gin` is a *trusted* extension (PG13+), so the database owner can create it. Managed
    Postgres (RDS, Cloud SQL, Azure) offer it, and it is in the `pgvector/pgvector` images
    (contrib).
  - `CREATE INDEX` inside the migration transaction blocks writes on `observations` while it
    builds. That is acceptable for a preview; document it in the operator guide's upgrade notes.

## Assumptions

- The 10k-row slowness comes partly from the unscoped GIN index (the load DB holds 111k rows
  across three projects) — supported by `schema.ts:166-167` and the Phase 7 10k p50 128 ms vs 1k
  31 ms — Tasks 2, 7 depend on it; Task 1 confirms or refutes before Task 2 starts.
- The per-query `st` CTE is a significant share at 100k (it reads every visible row's tsvector
  length) — supported by `search-sql.ts:121-125` — Task 3 depends on it; Task 1 confirms.
- An **exact, filtered** per-term df count — the same filters and simple-or-English match as
  `hit`/`m` — through the scoped index is much cheaper than today's `hit` + `m` construction.
  The reason: a plain-lexeme GIN match needs no recheck, so `count(*)` does not detoast
  tsvectors, while `m` evaluates `@@` per term per hit row. **Unverified.** Task 1 measures both,
  and this is the go/no-go for Task 4 (Pre-Mortem 2).
- Statistics (N, avgdl) over all rows of the project — not only the caller's visible, valid,
  type/author-filtered rows — do not move the eval gate — supported by the private share being small in the eval corpora — Task 3; the eval
  gate in Task 6 decides.

## Testing Strategy

- **Unit:** SQL-building functions (`buildCandidateSql` variants, pruning parameters, the exactness
  bound) in `search-sql.test.ts` (new, no database).
- **Pg (CI):** `search-sql.pg.test.ts` and a new `search-prune.pg.test.ts`:
  - **equivalence:** on seeded corpora with skewed vocabularies, the pruned and unpruned
    (`forcePrune: false`) fts candidate lists are identical (ids, order) for 200+ generated
    queries, across visibility, type and author filters;
  - the fallback path fires when the bound fails;
  - trigger-maintained `tsv_len_sum` equals `sum(length(tsv_simple))` after insert, update,
    delete, purge, prune and promote;
  - migration V3 on a V2 database with rows (backfill correct, old indexes gone).
- **Eval (local, opt-in):** synthetic and private corpora, full hybrid and `COMPONENT=fts`, before
  and after.
- **Load (local, cpusets):** the full `deploy/compose/load/run.sh` before (baseline from Task 1) and
  after.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| `btree_gin` missing on someone's Postgres | Low | Migration fails | `CREATE EXTENSION IF NOT EXISTS btree_gin` with a clear error message naming the extension; operator guide lists it as a prerequisite; `serve` startup check reports it |
| Index rebuild locks writes on large existing deployments | Medium | Write outage during upgrade | Document in the operator guide (upgrade notes, expected duration per 100k rows measured in Task 2); the feature is a preview |
| Stats trigger adds write latency or read-path lock waits | Medium | Write-ack SLO; contention | Not every UPDATE of `observations` goes through `bumpProject`: `getObservations` `markUsed` on the read path (`observations.ts:186`) and maintenance decay (`maintenance.ts:72`) do not. So INSERT/DELETE use statement triggers, and UPDATE uses a **row-level** trigger `AFTER UPDATE OF title, content, ident_text … WHEN (length(OLD.tsv_simple) <> length(NEW.tsv_simple))`. Use-count and quality updates never touch `projects`. Measure write ack in Task 7 |
| Pruning changes results | Low | Quality | Exactness check + full-query fallback; equivalence pg test; eval gate |
| Exact filtered df costs as much as today's `hit` scan | Medium | No latency gain | Task 1 measures it before any pruning code is written; if the gain is < 30% of the fts branch, stop and report (Pre-Mortem 2). df is never estimated: estimates would change scores |

## Pre-Mortem

_Assume this plan failed. Most likely internal reasons:_

1. **The bottleneck is not where the SQL reading suggests.** For example, it is the tf rescoring's
   `unnest(o.tsv_simple)` detoasting, or the vector exact scan. (Task 1.) → Trigger: Task 1's
   `EXPLAIN ANALYZE` shows `hit`/`st` under 30% of the fts branch time. Then re-plan Tasks 3–5
   around the measured node, and tell the user before implementing.
2. **Pruning does not pay.** Either the exact filtered df count costs about as much as today's
   `hit` + `m` construction (Task 1), or the exactness check rarely holds, so the fallback runs.
   (Tasks 1, 4.) → Trigger: Task 1's df count + pruned-pass estimate saves < 30% of the fts branch
   at 100k, or Task 4's bench shows a fallback rate > 30% of load queries. **Stop and report**:
   the alternatives (estimated df, dropping common terms) change results and need the user's
   decision.
3. **The composite GIN index is not used**: the planner prefers the B-tree on `(tenant_id,
   project_id, created_at)` plus a filter. (Task 2.) → Trigger: `EXPLAIN` after V3 shows no
   `Bitmap Index Scan on observations_tsv_*_scoped` for the 10k project. A multicolumn GIN index
   needs no predicate on its leading column, so check for the index node, not for a tenant
   predicate.

## Execution Waves

All sequential: each task changes the same search path, and Task 1's numbers gate the rest.

**Wave 1** — Task 1 (profile + baseline)
**Wave 2** — Task 2 (migration V3: scoped GIN + length statistics)
**Wave 3** — Task 3 (statistics in the search SQL)
**Wave 4** — Task 4 (MaxScore pruning)
**Wave 5** — Task 5 (vector side, conditional)
**Wave 6** — Task 6 (eval gate)
**Wave 7** — Task 7 (load re-measure + docs)

## Goal Verification

### Truths

1. `src/knowledge/server/storage/pg/schema-v3.ts` contains `CREATE EXTENSION IF NOT EXISTS btree_gin` and `USING gin (tenant_id, project_id, tsv_simple)`.
2. `buildCandidateSql` output no longer contains `avg(length(o.tsv_simple))` (the per-query `st` scan) — asserted in `search-sql.test.ts`.
3. `bun test src/knowledge/server/storage/pg/search-prune.pg.test.ts` (with `SENTINAL_TEST_PG_URL`) passes, including the pruned-vs-unpruned equivalence over ≥ 200 queries.
4. The eval gate (`SENTINAL_EVAL_SERVER=1 … server-eval.pg.e2e.ts`) passes on the synthetic corpus; the private corpus result is reported (not committed) with every set's CI hi ≥ 0.
5. `docs/knowledge-server-operations.md` "Load results" has a dated table with the new search, write-ack and embedding-lag numbers against the unchanged targets, labelled "isolated cpusets on one host".
6. `deploy/compose/postgres/init.sh` and `src/knowledge/server/testing/pg-harness.ts` create `btree_gin`.

### Artifacts

| Artifact | Provides | Exports |
|---|---|---|
| `src/knowledge/server/bench/search-explain.ts` | Profiling script (EXPLAIN per branch/CTE, df-count cost) | CLI entry |
| `src/knowledge/server/storage/pg/schema-v3.ts` | Migration V3 | `v3Sql` |
| `src/knowledge/server/storage/pg/search-sql.ts` | Stats from `projects`, MaxScore pruning | `buildCandidateSql`, `searchCandidates`, `PRUNE_*` constants |
| `src/knowledge/server/storage/pg/search-prune.pg.test.ts` | Equivalence + fallback + stats tests | — |
| `docs/knowledge-server-operations.md` | New load results, btree_gin prerequisite, upgrade note | — |

### Key Links

| From | To | Via | Pattern |
|---|---|---|---|
| `schema.ts` | `schema-v3.ts` | MIGRATIONS entry | `version: 3` |
| `search-sql.ts` | `projects.tsv_len_sum` | corpus stats | `tsv_len_sum` |
| `search-sql.ts` | `observations_tsv_simple_scoped` | composite index use | `o.tenant_id = current_setting` or equivalent tenant predicate |
| `pg-harness.ts` | `btree_gin` | test DB setup | `btree_gin` |

## Progress Tracking

- [ ] Task 1: Profile the search SQL and record a baseline (Wave 1)
- [ ] Task 2: Migration V3 — scoped GIN indexes + maintained length statistics (Wave 2)
- [ ] Task 3: Corpus statistics from `projects` in the search SQL (Wave 3)
- [ ] Task 4: MaxScore common-term pruning with exactness check (Wave 4)
- [ ] Task 5: Vector side, only if Task 1 says so (Wave 5)
- [ ] Task 6: Eval gate, synthetic + private (Wave 6)
- [ ] Task 7: Load re-measure (search, write ack, embedding lag) + docs (Wave 7)
      **Total Tasks:** 7 | **Completed:** 0 | **Remaining:** 7

## Implementation Tasks

### Task 1: Profile the search SQL and record a baseline

**Objective:** Measure where the database stage spends its time for the load queries at 1k/10k/100k rows, before changing anything.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/server/bench/search-explain.ts` (bench script, like `embed-load.bench.ts`; excluded from `bun test` by name)
- Modify: this plan (a `## Baseline` section with the numbers)

**Key Decisions / Notes:**

- Seed with `tests/load/seed.ts` into a `phase-prune-` named Postgres container on cpuset `0-2`.
  Use the same image (`pgvector/pgvector:pg17`). Remove only that container.
- For 50 load-style queries per size (from the seed's query generator), record:
  - `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)` of the full candidate statement;
  - the same with `vector: "none"` (fts alone) and `fts: false` (vector alone);
  - per-CTE timings, by running the statement truncated after `hit`, after `st`, and after `pool`
    (wrapped `SELECT count(*)`).
- **Go/no-go measurement for Task 4:** the exact filtered df per query term. Use
  `SELECT count(*) FROM observations o WHERE <FILTER_O> AND (o.tsv_simple @@ to_tsquery('simple', $t) OR o.tsv_en @@ to_tsquery('english', $t))`,
  with the same filters and match as `hit`/`m`, over the load queries' terms.
  - Measure it with the global GIN and with a temporary composite index (bench database only).
  - Compare it against the `hit` + `m` share of the same query.
  - Also estimate the pruned pass: `hit` restricted to the rare terms.
  - Record the projected saving; < 30% of the fts branch at 100k is a no-go for Task 4.
- Run one load baseline: `deploy/compose/load/run.sh` with defaults (`EMBED_THREADS=2` is now the
  compose default), output under `$TMPDIR`.
- If the measurements contradict the Assumptions, **stop and report** to the user (Pre-Mortem 1)
  before Task 2.

**Definition of Done:**

- [ ] `## Baseline` in this plan: p50/p95 per size for full / fts-only / vector-only, per-CTE share, exact filtered df-count cost vs `hit` + `m` (global vs composite index), projected pruning saving, and the load-suite table
- [ ] Decision recorded: Task 5 needed or not (vector-only p50 at 10k > 20 ms?)
- [ ] Decision recorded: Task 4 go/no-go (projected saving of exact-df pruning ≥ 30% of the fts branch at 100k); a no-go is reported to the user before Task 2
- [ ] Bench container removed; no other Docker resource touched

**Verify:**

- `bun src/knowledge/server/bench/search-explain.ts --help` runs; `docker ps -a --format '{{.Names}}' | grep -c phase-prune` is 0 afterwards

### Task 2: Migration V3 — scoped GIN indexes + maintained length statistics

**Objective:** Project-scoped full-text indexes, and `projects.tsv_len_sum` kept exact by a trigger.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/knowledge/server/storage/pg/schema-v3.ts`, `src/knowledge/server/storage/pg/schema-v3.pg.test.ts`
- Modify: `src/knowledge/server/storage/pg/schema.ts` (MIGRATIONS), `src/knowledge/server/testing/pg-harness.ts`, `deploy/compose/postgres/init.sh`, `deploy/helm/sentinal-knowledge/templates/postgres-dev.yaml`, `deploy/scripts/image-offline-check.sh`, `docs/knowledge-server-operations.md` (prerequisites + upgrade note)

**Key Decisions / Notes:**

- V3 SQL:
  - `CREATE EXTENSION IF NOT EXISTS btree_gin`;
  - `CREATE INDEX observations_tsv_simple_scoped ON observations USING gin (tenant_id, project_id, tsv_simple)` and the same for `tsv_en`;
  - drop `observations_tsv_simple` / `observations_tsv_en`;
  - `ALTER TABLE projects ADD COLUMN tsv_len_sum bigint NOT NULL DEFAULT 0, ADD COLUMN tsv_rows bigint NOT NULL DEFAULT 0`;
  - a backfill of both (`sum(length(tsv_simple))`, `count(*)`) per `(tenant_id, project_id)`.
  - `tsv_rows` is the trigger's own row count, so avgdl never mixes a trigger-kept sum with the
    hand-maintained `row_count`.
  - **Order inside V3:** extension, new indexes, drop the old ones, columns, backfill, then
    triggers.
- **Triggers.** Not every UPDATE of `observations` passes through `bumpProject`: `markUsed` on
  the read path (`observations.ts:186`) and maintenance decay (`maintenance.ts:72`) do not, and a
  transition-table trigger cannot take a column list.
  - **INSERT / DELETE:** statement-level triggers with transition tables. They aggregate
    `sum(length(tsv_simple))` and `count(*)` per project, and update `projects` in
    `(tenant_id, project_id)` order (a plpgsql loop over the ordered aggregate).
  - **UPDATE:** a row-level trigger, `AFTER UPDATE OF title, content, ident_text ON observations
    FOR EACH ROW WHEN (length(OLD.tsv_simple) IS DISTINCT FROM length(NEW.tsv_simple))`. It applies
    the length delta. `use_count`, `quality_score`, visibility and validity updates never fire it,
    so the read path takes no `projects` lock.
  - Plain invoker rights: the app role already updates `projects`, and the RLS tenant settings
    are present in every `withScope` transaction.
  - pg test: concurrent `getObservations(markUsed)` on one project while a write transaction
    holds the projects row does not block (statement timeout 1 s).
- `row_count` stays maintained by `bumpProject` (unchanged).
- Tests (pg): V2 → V3 on a database with rows across two tenants:
  - the backfill is exact;
  - the new indexes exist and the old ones are gone;
  - `tsv_len_sum` / `tsv_rows` equal `sum(length(tsv_simple))` / `count(*)` after
    `createObservation`, update, delete, purge, maintain prune and decay, promote, `markUsed` and
    an alias add (using the storage API, not raw SQL);
  - `EXPLAIN` of an fts match on project X shows the `observations_tsv_simple_scoped` index node.
- Measure the V3 build time on the Task 1 100k seed and put the figure in the operator guide's
  upgrade note ("writes block while V3 builds its indexes: ~N s per 100k rows on …").
- `serve`: if `btree_gin` is not available, the migration error must name it. Check the existing
  migrate error path, and add a test.

**Definition of Done:**

- [ ] `bun test src/knowledge/server/storage/pg/` (with `SENTINAL_TEST_PG_URL`) passes, including `schema-v3.pg.test.ts`
- [ ] `LATEST_VERSION` is 3; `migrate.pg.test.ts` still passes
- [ ] Operator guide: `btree_gin` prerequisite + upgrade note with the measured build time
- [ ] `bun test deploy/tests` passes

**Verify:**

- `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/schema-v3.pg.test.ts`

### Task 3: Corpus statistics from `projects` in the search SQL

**Objective:** Remove the per-query project scan (`st`), and make the fts branch use the scoped index.
**Dependencies:** Task 2
**Wave:** 3

**Files:**

- Create: `src/knowledge/server/storage/pg/search-sql.test.ts` (SQL-shape unit tests, no DB)
- Modify: `src/knowledge/server/storage/pg/search-sql.ts`, `src/knowledge/server/storage/pg/search-sql.pg.test.ts`

**Key Decisions / Notes:**

- `st` becomes:
  `SELECT greatest(p.tsv_rows, 1)::float8 AS n, greatest(p.tsv_len_sum::float8 / greatest(p.tsv_rows, 1), 1) AS avgdl FROM projects p WHERE p.project_id = $1`.
  RLS supplies the tenant.
- A tenant predicate in `hit` is not needed for the multicolumn GIN index to be used. Add one
  only if Task 2's `EXPLAIN` shows the index is not chosen.
- The df per term stays computed over the visible hits (unchanged) in this task, so only N and
  avgdl change.
- pg test: on the existing search fixtures, fts candidate lists are unchanged when every row is
  team-visible and valid **and the query has no type or author filter** (today's `st` applies all
  of `FILTER_O`, so the stats are identical only then). Document the expected difference
  otherwise; the eval gate (Task 6) judges it.

**Definition of Done:**

- [ ] `search-sql.test.ts`: the fts SQL contains `tsv_len_sum` and no `avg(length(`
- [ ] `search-sql.pg.test.ts` passes; the eval quick check (`SENTINAL_EVAL_COMPONENT=fts`, synthetic) is unchanged or within CI
- [ ] Task 1's bench re-run: the `st` share is gone; numbers recorded in the plan

**Verify:**

- `bun test src/knowledge/server/storage/pg/search-sql.test.ts`; `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/search-sql.pg.test.ts`

### Task 4: MaxScore common-term pruning with exactness check

**Objective:** Very common terms stop driving the match set. The fts candidates stay identical to the unpruned query whenever the exactness check passes; otherwise the query falls back to the full one.
**Dependencies:** Task 3
**Wave:** 4

**Files:**

- Create: `src/knowledge/server/storage/pg/search-prune.pg.test.ts`
- Modify: `src/knowledge/server/storage/pg/search-sql.ts` (and split a `search-prune.ts` out if `search-sql.ts` would pass 400 lines), `src/knowledge/server/storage/types.ts` (`forcePrune?: boolean` on `CandidateQuery`, test-only like `forcePlan`), `src/knowledge/server/storage/pg/search-sql.test.ts`

**Key Decisions / Notes:**

- **Step A (exact df):** one statement computes each term's **exact** df with the same filters
  (`FILTER_O`) and match (simple-or-English form) as today's `hit`/`m`, through the scoped index.
  - A term is *common* when df/N > `PRUNE_DF_RATIO` (from Task 1, default .05), with N from
    Task 3.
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
- **Fallback:** if the check fails, run today's full statement. Implement it as two statements
  inside the same `withScope` transaction (pruned first, full only when needed); never on a pooled
  connection.
- Metrics: count pruned / fallback queries (`searchStage` label `prune: hit|fallback|off`, or a new
  counter — follow `ServerMetrics`).
- **Equivalence pg test:**
  - Generate a skewed corpus: Zipf vocabulary, 5k rows, plus private rows of two authors, invalid
    rows and two types.
  - Run 200+ generated queries of 2–5 terms (a mix of rare and common), each with filters.
  - Assert `forcePrune: true` (with fallback) gives exactly the `forcePrune: false` fts list (ids
    and order).
  - Assert a pruned-and-accepted path was taken for ≥ 30% of the queries, so the test cannot pass
    by always falling back.

**Definition of Done:**

- [ ] `search-prune.pg.test.ts` equivalence over ≥ 200 queries passes; the accepted-prune share is asserted
- [ ] Fallback path covered (a query whose bound fails)
- [ ] Bench re-run on the 100k seed: fts p50/p95 and fallback rate recorded in the plan
- [ ] `search-sql.ts` ≤ 400 lines (split if needed)

**Verify:**

- `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/search-prune.pg.test.ts`

### Task 5: Vector side (conditional)

**Objective:** If Task 1 shows the vector branch > 20 ms p50 at 10k rows, reduce it. Otherwise record that it is not needed.
**Dependencies:** Task 4
**Wave:** 5

**Files:**

- Modify (only if needed): `src/knowledge/server/storage/pg/search-sql.ts`, `src/knowledge/server/config.ts` (`VECTOR_EXACT_MAX_ROWS` default), `src/knowledge/server/storage/pg/search-sql.pg.test.ts`

**Key Decisions / Notes:**

- Options, in order:
  1. Lower `VECTOR_EXACT_MAX_ROWS`, so HNSW starts earlier. Its recall must still pass the canary
     (`canary.pg.test.ts`, recall@10 ≥ .95).
  2. Drop the `+ 0` trick only if the planner then still keeps the exact scan.
- Any change must keep the eval gate (Task 6).

**Definition of Done:**

- [ ] Plan records "not needed" with Task 1's numbers, OR the change + its before/after numbers + canary pass

**Verify:**

- `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/canary.pg.test.ts src/knowledge/server/storage/pg/search-sql.pg.test.ts`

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

- [ ] Synthetic gate passes; private gate passes or is escalated
- [ ] `## Eval` section filled; `git diff` contains no private query text (scan as in the master plan's merge procedure)

**Verify:**

- `SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1 bun test ./src/knowledge/server/eval/server-eval.pg.e2e.ts`

### Task 7: Load re-measure + docs

**Objective:** Re-run the load suite on isolated cpusets. Record search, write ack and embedding lag against the unchanged targets, and update the docs.
**Dependencies:** Task 6
**Wave:** 7

**Files:**

- Modify: `docs/knowledge-server-operations.md` (Load results: new dated section; keep Phase 7's for comparison), `docs/knowledge-server.md` (Limits), `docs/plans/2026-12-18-distributed-knowledge-server.md` (Deferred follow-ups: mark search pruning and write-ack re-measure done or update them), `src/knowledge/server/HA.md` (search notes), `.sentinal/rules/sentinal-knowledge-server.md` (search section: scoped GIN, stats trigger, pruning)

**Key Decisions / Notes:**

- Run `deploy/compose/load/run.sh` with defaults, the same cpusets as Phase 7 and
  `EMBED_THREADS=2`, and compare with Task 1's baseline run.
- Label the results "isolated cpusets on one host (10-vCPU Docker VM), not dedicated hardware".
- If a target is still missed, say so plainly and keep the follow-up open, with the new numbers.
- Clean up only the load project's resources (`down -v` of its own compose project).

**Definition of Done:**

- [ ] New "Load results" table with search 1k/10k/100k, write ack (split/combined), embedding lag, each with verdict
- [ ] Docs and master-plan follow-ups updated to match the numbers
- [ ] `bun test` full suite passes; typecheck, plugin typecheck, eslint, prettier clean

**Verify:**

- `bun test`; `bun run typecheck && bun run typecheck:plugin && bun run lint && bun run format:check`
