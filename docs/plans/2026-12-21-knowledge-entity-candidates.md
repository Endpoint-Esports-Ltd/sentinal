# Independent Entity Candidates for Server Search Fix Plan

Created: 2026-12-21
Status: CANCELLED
Approved: Yes
Iterations: 1
Worktree: No
Type: Bugfix

## Summary

**Symptom:** Server session-start context misses relevant observations that local restore finds:
private session recall .884 vs .916 (Phase 4 follow-up "Session recall boundary").
**Trigger:** An observation that touched one of the session's changed files, but is ranked by
neither the vector nor the keyword search in their top 50, and is older than the 20 newest file
matches.
**Root Cause:** `src/knowledge/server/search/ranking.ts:110-117`. In `entityMode: "list"` (the
production default), the server's entity list is only the vector and keyword candidates that
carry `entityMatch`, so a file-related row outside both top-50 lists is unreachable. The local
search fuses an independent entity list (`src/memory/search/fusion-search.ts:115`,
`store.entityMatches`: every observation with a matching entity, newest first, limit 50). Also,
`buildServerSessionContext` (`src/knowledge/server/session-context.ts`) does not pass the
changed files to `searchProject`; it relies on path-like tokens in the query, so a changed file
whose name is not path-shaped (`Makefile`) never becomes an entity key there. Local passes
`files: changedFiles`.

## Investigation (2026-12-21)

- Private corpus rebuilt locally from a `memory.db` copy (`tests/eval/corpus/from-memory-db.ts`,
  under `$SENTINAL_HOME/eval`, never in the repo): 1 973 observations, 12 session cases.
- Per-session diagnostic (server vs local-sidecar, budget 500, plain): 10 sessions identical; the
  whole gap is 2 sessions with 3 relevant observations about 45 days older than the session. On
  the server, 2 were absent from the hybrid search's top 60 and 1 ranked 51st (past the
  50-candidate cut). (−.053 − .333) / 12 = −.032, the Phase 4 mean.
- Key derivation is equivalent: both use `extractEntities` on the files plus path-like query
  tokens. Both order entity matches newest first. The difference is only independence, plus the
  missing `files`.
- This is parity with the local pipeline, not tuning: no weight, limit or constant is fitted.
  Limit = the candidate limit (50), as locally.

## Behavior Contract

### Fix Property (C => P)

**When** a search has entity keys (changed files and/or path-like query tokens), the candidate
lists include an **independent entity list**: visible, filtered (`FILTER_O`) observations with a
matching `observation_entities` key, newest first, `LIMIT limit`. In `entityMode: "list"` it is
the third RRF list (weight `we` from `fusionWeights`). Session context passes `changedFiles` as
`files`.

### Preservation Property (!C => unchanged)

- Searches without entity keys: identical lists and ranking.
- `entityMode: "boost"`: unchanged (boost stays on vector/keyword candidates).
- Gate (`server-eval.pg.e2e.ts`): synthetic, per set A–D, server point estimate ≥ local-sidecar
  and CI hi ≥ 0; private, every CI contains 0 (as Phase 4). Session recall: private gap closes
  (mean ≥ 0 expected), synthetic stays .758.
- Latency: the entity statement is one indexed lookup (`observation_entities_key`). The search
  bench at 1k/10k/100k must not regress beyond noise.

## Fix Approach

**Files:** `src/knowledge/server/storage/types.ts` (`CandidateLists.entity?`),
`src/knowledge/server/storage/pg/search-sql.ts` (entity statement) + `search-run.ts` (run it in
the keyword transaction, which then runs when there are terms **or** entity keys),
`src/knowledge/server/storage/memory.ts` (same list, contract parity),
`src/knowledge/server/storage/contract-search.ts` (contract test),
`src/knowledge/server/search/ranking.ts` (use `lists.entity` when present; candidates from it
join `byId`), `src/knowledge/server/session-context.ts` (`files: req.changedFiles`).
Docs: master plan follow-up, `docs/knowledge-server.md` (Limits), rule file.

Also, as approved by the user on 2026-12-21: the 10k search p50 SLO becomes **40 ms** (was 30;
measured 37.3 ms on dedicated hardware, p95 44.5 ms; the client's search budget is 300 ms).
Master plan + operations guide + Limits.

**Tests:**

- Regression (pg + memory contract): a file-related row ranked by neither list (unrelated
  text, far vector) is in `lists.entity` and in `searchProject` results for a query naming the
  file; respects types/author/validity/visibility filters.
- Session context: a non-path-shaped changed file (`Makefile`) reaches the entity list.
- Preservation: no entity keys → `lists.entity` empty/absent and rankings identical; boost mode
  unchanged.

## Plan review changes (iteration 1)

- **Eval leak (must fix):** `asOf.searchCandidates` (`src/knowledge/server/eval/server-adapter.ts`)
  asks storage for `limit: ALL` and time-filters only `vector`/`fts`. It also gets
  `entity: c.entity && keep(c.entity, q.limit)`, with a test that a future row never appears in
  the entity list. Added to Files.
- **Deliberate deviation from local (must fix):** locally the entity list is limited by project
  only, and type/author/validity are applied after fusion. The server applies `FILTER_O`
  (types, author, validity, **visibility**) **before** the `LIMIT`. Visibility has to be
  filtered there for security, and filtering first gives at least as many usable rows. Order is
  exactly local's: observation `created_at DESC, id DESC`.
- **Entity-only candidates:** full `CAND_COLS` via `toCandidate` with `entityMatch: true`;
  `ranking.ts` uses `lists.entity` as returned when it is present (the derived list only when it
  is absent), merges its rows into `byId`, and keeps the "empty entity list → two-list fusion"
  short-circuit. Ranking unit tests cover this.
- **Shared lookup:** the key match reuses the storage's existing entity logic: `entityHits`
  in pg (`observation_entities` key = ANY) and `memory.ts`. The pg statement differs only in
  `FILTER_O` and `CAND_COLS`. One helper builds the key predicate for both.
- **Keys:** deduplicated and capped (64) before SQL.
- **Keyword transaction:** the full-text statement (and pruning) runs only with terms. The entity
  statement runs only with keys and is never pruned. Both run inside the same scoped
  transaction, and the transaction runs when there are terms **or** keys.
- **Limit:** `q.limit` (the server's candidate limit, 50, as the vector/keyword lists). The
  server search has no deep paging of candidates; local's `max(CANDIDATES, offset + limit)`
  equals 50 for every server-side request.
- **Latency:** a 100k bench case with a key that matches thousands of rows, plus EXPLAIN. If the
  newest-first sort over many matches is slow, an index on `observation_entities (tenant_id,
  project_id, key, observation_id)` + a join ordered on `observations_recent` is the fallback;
  numbers recorded either way.
- **Sets B/C:** expected direction: B (identifier + intent) and C (error line) queries with path
  tokens gain entity-only candidates. Local scores them this way, so the expectation is equal or
  better versus local. Per-set nDCG before/after is recorded for synthetic and private.
- **More tests:** another author's private row never comes back through the entity list; boost
  mode identical with keys present; no keys → no entity list and identical ranking.
- **SLO change:** a separate commit; before/after bench numbers reported separately, and 10k p50
  must stay ≤ 40 ms after this change.

## Outcome (2026-12-21): cancelled

Implemented and tested (contract, ranking, session files, eval `asOf` leak), then measured. **No
effect**: every eval number is identical to `main` on both corpora (synthetic A .540, B .998,
C .959, D .325, session recall .758 = local; private B .717, C .843, session recall .884 vs local
.916, mean −.032, CI [−.092, 0]). Cost: +1–4 ms search p50 with an entity key (laptop bench; the
statement itself 0.1–1.6 ms at 100k rows, planner picks the key index for rare keys). The code is
kept on a local branch, not merged. The 10k p50 SLO change (40 ms) shipped separately.

**The root cause above was wrong.** The first diagnostic searched the whole corpus, including rows
newer than each session; those pushed the missing rows out of the top 50. Replayed at session time
(as the eval does), the missing rows are already in the server's lists (session 6: vector ranks 3
and 8, also in `entityHits`). They are lost in packing:

- **Author label (about half):** server items carry `author`, which `renderLine`
  (`src/retrieval/session-context.ts`) adds to every line; the local reference's items have none.
  More tokens per line → fewer items in the 500-token budget. Blanking the author: mean
  −.032 → −.018 (session 5 packs 20 items instead of 18).
- **Hybrid order (the rest, session 6):** the server's search ranks the two relevant rows lower
  than local's, so they fall past the budget cut.

Follow-up (user decision 2026-12-21): a fair eval that compares both paths with the same line
format; the product keeps showing authors.

## Progress Tracking

- [x] Task 1: Independent entity list (storage, ranking, session files)
- [ ] Task 2: Eval gate (synthetic + private) and latency bench
- [ ] Task 3: Docs (incl. 10k SLO 40 ms); verify
      **Tasks:** 3 | **Done:** 1 | **Left:** 2

## Tasks

### Task 1: Independent entity list

**TDD:** regression tests fail first (row missing) → implement → green, incl.
`search-rescore.pg.test.ts`, `search-prune.pg.test.ts`, `search-run.pg.test.ts`, contract.

### Task 2: Eval gate and latency

`SENTINAL_EVAL_SERVER=1` on synthetic and on the private copy (numbers only, never committed
text); local search bench 1k/10k/100k before/after.

### Task 3: Docs; verify

Full suite (with and without `SENTINAL_TEST_PG_URL`), typecheck ×2, eslint, prettier.
