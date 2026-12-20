# Knowledge server — HA and topology notes (Phase 4)

Operator notes for running more than one replica. Phase 7 owns the full
operations guide (`docs/knowledge-server-operations.md`); this file records
the Phase 4 contracts and the measurements behind the topology advice.

## Roles

`sentinal knowledge-server serve --role all | api | embed`

| Role    | Serves                                 | Embed queue | Typical use                         |
| ------- | -------------------------------------- | ----------- | ----------------------------------- |
| `api`   | every route                            | no          | the HTTP tier, scaled horizontally  |
| `embed` | only `/healthz`, `/readyz`, `/metrics` | yes         | one or more embedding workers       |
| `all`   | every route                            | yes         | single-node / small or dev installs |

**Recommendation: split `api` + `embed` is the default topology.** Inference
is synchronous CPU work on the replica's main thread. In `--role all` a write
burst keeps that thread busy with document embeddings, so HTTP requests queue
behind them (measured below). `EMBED_THREADS` (default 1) keeps an `all`
replica from taking every core; a dedicated `embed` replica should run
`EMBED_THREADS=0` (all cores).

- `Bun.SQL` has no `LISTEN`: a write wakes the queue of **its own** replica
  only. An `embed` replica learns of writes made on `api` replicas by polling
  (`EMBED_POLL_MS`, default 500 ms). Use 100 ms on dedicated embed replicas:
  queue wait is about half the poll interval.
- Embed jobs are claimed with `FOR UPDATE SKIP LOCKED` in batches of 32;
  any number of `embed` replicas can run.

## Stop and drain (`stop()`)

1. The listener stops accepting.
2. In-flight requests get up to `DRAIN_MS` (default 10 s); then connections
   are closed.
3. The queue finishes its current document and **releases** the rest of its
   claimed batch (claimable at once by another replica).
4. The embedder and the pool close. The process exits only after this, as
   exiting while ONNX is mid-inference is unsafe.

Give the orchestrator a termination grace period > `DRAIN_MS` +
`STOP_GRACE_MS` (15 s) — 25 s for the defaults. If `stop()` has not settled
by then, the process logs `stop did not finish before the deadline; forcing
exit` and exits 1 itself (`shutdown.ts`), so a wedged replica never outlives
its SIGTERM.

### Fixed: writes that never returned (Task 15 load)

On a `--role all` replica under the mixed load, a few `POST /observations`
never completed (23 of 760 in the reproduction; later writes interleaved and
completed normally) and SIGTERM then never exited. Traced to the commit-LSN
read: a **plain pooled** `Bun.SQL` query (`SELECT pg_current_wal_lsn()`) that
occasionally never resolved while every transactional statement kept working
(Postgres showed the connections idle). Not reproduced without the event loop
being blocked by inference, and a 46k-operation pool stress without such
blocks was clean — so it looks like a `Bun.SQL` (1.3.10) pooling defect under
main-thread stalls; not root-caused inside Bun.

- **Fix:** every statement on a request or queue path runs in `sql.begin`
  (a connection of its own): the WAL reads (`wal.ts`) and the queue's claim /
  fail / release (`jobs.ts`). Three repro runs after the fix: 3,263 writes,
  none stuck, clean exits (before: hung in 3 of 5 runs).
- **Guards (kept regardless):** `WRITE_TIMEOUT_MS` (default 30 s) answers
  any authenticated non-GET request that has not finished (every route except
  `/admin/` ones, which may legitimately run long) with 503 `WRITE_TIMEOUT` —
  retry with the same uid; a write that did commit replays (200). Counted in
  `sentinal_http_requests_total{status="503"}`. Shutdown force-exits after
  `DRAIN_MS + 15 s` (above).
- Do not add plain pooled queries (`` sql`…` `` outside `begin`/`withScope`)
  to hot paths; startup checks, migrations and the readiness `SELECT 1` are
  the only ones left.

## Rate limits

- `RATE_PER_MIN` (default 600) per `(tenant, subject)`, 429 with
  `retry-after`; `AUTH_FAIL_PER_MIN` (default 60) failed authentications per
  remote address. 0 turns a limit off.
- **Per replica**, in memory: behind a balancer with N `api` replicas the
  effective limit is up to N×. Size the limit per replica.

## Read-your-writes (commit LSN)

- A write answers with the commit LSN (`x-sentinal-lsn` header and `lsn` in
  the body): `pg_current_wal_lsn()` read after the commit.
- A later read may send it back as `x-sentinal-min-lsn`. On a primary this is
  a no-op; on a standby the route waits up to `LSN_WAIT_MS` (default 1 s) for
  `pg_last_wal_replay_lsn() ≥ min`, else answers 503 `NOT_CAUGHT_UP`.
- Read replicas are not deployed by Phase 4; this is the contract they need.

## Other limits

- Bodies above `LISTENER_MAX_BODY` (2 MiB) are refused by the listener before
  buffering; the JSON parser's own limit is 1 MiB.
- `/metrics`: `METRICS=loopback` (default) | `public` | `off`; labels never
  carry project ids, subjects, tokens or query text.

## Measured (2026-12-18, Task 15 load suite)

`tests/load/run.sh` on one laptop (Apple Silicon; Postgres 17 + pgvector in
Docker, k6 in Docker, the replicas — all sharing the same CPU), 10k-row
project, 20 searches/s (half cold) + 20 writes/s for 60 s. Run 2: embed
replica at 1 thread / 500 ms poll. Run 5 (final): `EMBED_THREADS=0` and
`EMBED_POLL_MS=100` on the embed replica, the hang fix, a clean 10k project.

| During the write burst (ms) | split `api` + `embed` | combined `all` |
| --------------------------- | --------------------- | -------------- |
| search p95 / p99, run 2     | 162 / 449             | 216 / 320      |
| search p95 / p99, run 5     | 133 / 320             | 128 / 182      |
| write ack p95 / p99, run 2  | 38 / 251              | 25 / 92        |
| write ack p95 / p99, run 5  | 36 / 150              | 24 / 62        |
| embedding lag p95, run 2    | 2,118                 | 49             |
| embedding lag p95, run 5    | 246                   | 49             |

On a single host the split does not buy latency: both topologies compete for
the same cores and Postgres, and `all` avoids the cross-process poll. The
split is still the recommended production default because it isolates
inference from the HTTP tier **when the roles run on separate nodes**, scales
each tier independently, and keeps inference stalls off the HTTP tier. On separate
machines (2026-12-19, `deploy/compose/load/run-multihost.sh`) both topologies meet the write-ack
and embedding-lag targets (split lag p95 236 ms, combined 47.5 ms): the single-host split lag was
CPU contention. Numbers: the ops guide's "Load results (one machine per tier)".

## Search cost (search-pruning plan, 2026-12-19)

The keyword half of search is the expensive part on large projects. Three changes keep it
bounded, and none changes a result:

- **Corpus statistics on write.** BM25's N and average length come from
  `projects.tsv_rows` / `tsv_len_sum` (schema V3), kept by triggers on `observations`. The
  UPDATE trigger fires only when a text column changes the tsvector length, so usage marking (`markUsed`) and
  decay never lock `projects`.
- **tf once per term.** The rescoring lateral carries `OFFSET 0`, so the planner does not
  inline it and evaluate the tf subquery twice.
- **Exact-df MaxScore pruning** from `PRUNE_MIN_ROWS` (default 30k) rows
  (`storage/pg/search-prune.ts`). One pass counts every term's df; rows are matched on the rare
  terms only, and the pruned list is kept only when its pass-1 floor is above what any
  common-only row could score. Otherwise the full keyword half runs again
  (`sentinal_search_prune_total{result="fallback"}`).
- **Parallel halves** (`storage/pg/search-run.ts`, 10k-latency plan). The vector half and the
  keyword half run as two `withScope` transactions at once, so a search holds **two** pool
  connections (and up to 2 × `work_mem`). Both are settled before the search answers or
  throws. The two snapshots may differ: a write committed between them can appear in one list
  only. Before, without pruning, one statement saw one snapshot. On unchanging data the results
  are identical (`search-rescore.pg.test.ts`). Measured at 10k rows, one client: p50 62.8 →
  45.9 ms. At 8 concurrent clients on a saturated container: even at 1k/10k, better at 100k.

`SEARCH_WORK_MEM_MB` (default 8) is set per search transaction with `set_config(…, true)`;
never use a session `SET` on pooled connections.
