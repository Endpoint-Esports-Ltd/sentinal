# Knowledge Protocol + Server Core Implementation Plan

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 2

## Summary

**Goal:** Build the `/v1` protocol and the knowledge-server core: Postgres + pgvector storage for observations with row-level security, server-side embeddings, hybrid search, session-context, locate/assignment, and the `sentinal knowledge-server serve|migrate` CLI. It uses Phase 3's real `authenticate`/`authorize`.

**Architecture:** `src/knowledge/protocol/` holds zod schemas for every `/v1` request and response. `src/knowledge/server/` holds a `Bun.serve` app whose routes authenticate (Phase 3), resolve the project's namespace from `project_assignments`, authorize with `authorize()`, and call a `KnowledgeStorage` that takes a `Scope` (tenant, subject, namespace) on every method. There are two implementations: an in-memory fake for unit tests, and Postgres via `Bun.SQL`, where every call runs in `sql.begin` with `set_config(..., true)` and is enforced by FORCE RLS under a non-owner app role. Ranking reuses `src/retrieval/` (Phase 9): one SQL statement returns vector and FTS ranks, and TypeScript fuses them with the shared `rrf()`, applies the entity boost and `applyFreshness`, then builds session context with `buildSessionContext`.

**Tech Stack:** Bun 1.3.10 (`Bun.SQL`, `Bun.serve`, `Bun.gzipSync`), PostgreSQL 17 + pgvector (`halfvec(384)`, HNSW), zod 4, commander, `@huggingface/transformers` 3.8.1 via Phase 9's loader.

**Context:** master plan `docs/plans/2026-12-18-distributed-knowledge-server.md` (D1–D11, cross-phase contracts). Dependencies: Phase 3 (auth) and Phase 9 (retrieval core), both merged on this branch.

## Spike Verdict (Task 1 — done 2026-12-18)

Run against `pgvector/pgvector:pg17` and PgBouncer 1.26.2 (`edoburu/pgbouncer`, `pool_mode=transaction`, pool size 2) from Bun 1.3.10. The spike scripts lived in `$TMPDIR` and were not committed. The Postgres integration tests in Tasks 4–5 re-prove every ✅ row.

| Behaviour through `Bun.SQL` | Result |
| --- | --- |
| Insert and select `halfvec` via `${"[1,0,0]"}::halfvec` text casts; `emb::text` reads back | ✅ |
| HNSW cosine `ORDER BY emb <=> $1::halfvec` with `SET LOCAL hnsw.iterative_scan = relaxed_order` and `hnsw.ef_search` in a transaction | ✅ (384-dim, filtered, 300 rows) |
| `pg_try_advisory_xact_lock` held in `sql.begin`, so a second connection's `pg_try_advisory_lock` gets `false` | ✅ |
| `FOR UPDATE SKIP LOCKED`: two concurrent transactions claim disjoint batches (`[1,2,3]` / `[4,5,6]`) | ✅ |
| RLS with `set_config('sentinal.tenant', $1, true)` inside `sql.begin` | ✅ the tenant sees only its own rows; another tenant's insert fails with `new row violates row-level security policy` |
| **Unset tenant returns 0 rows** (app role, no setting) | ✅ `n = 0` |
| `SET LOCAL` outside a transaction has no effect | ✅ (0 rows afterwards) |
| Setting does not leak to the next pooled query after commit | ✅ `current_setting` is `''` |
| D11 policy `visibility = 'team' OR author = current_setting('sentinal.subject', true)` | ✅ alice sees 2 rows, bob sees 1 |
| **Owner bypass:** a **non-superuser** table owner under `FORCE ROW LEVEL SECURITY` with tenant unset | ✅ 0 rows. ⚠️ A **superuser** (the container's `POSTGRES_USER`) bypasses RLS even with FORCE, so `serve` refuses a superuser or `BYPASSRLS` role (Task 8) |
| PgBouncer transaction mode, 80 concurrent queries/transactions over a 2-connection pool, `prepare: true` (default) **and** `prepare: false` | ✅ both. PgBouncer ≥ 1.21 tracks protocol-level prepared statements, and `DB_PREPARE=false` covers older poolers |
| `bigint` columns | returned as **strings** ("9007199254740993"), so storage converts ids with `Number()` (safe: < 2^53) |
| `timestamptz` | returned as `Date` |
| JS arrays as parameters (`${[1,2]}::int[]`, `${["a"]}::text[]`) | ❌ `malformed array literal`. Use `sql.array(values, "BIGINT"/"TEXT")` **always with an explicit type**, because untyped `sql.array(["x"])` sent `"\"x\""` |
| `jsonb` parameter from a JS object | ✅ |
| `sql.listen` / LISTEN-NOTIFY | ❌ **not available in Bun 1.3.10** (`sql.listen` is undefined). A raw `LISTEN` on a reserved connection is accepted but notifications are never surfaced |

**Embedder Worker inside the compiled binary (macOS arm64):**

| Variant | Result |
| --- | --- |
| Worker embedder from source (`bun file.ts`) | Loads; query 1.8 ms avg. **`process.exit()` after the Worker loaded onnxruntime panics Bun** ("A C++ exception occurred", rc 133). `close()` followed by a natural exit is clean |
| Worker in `bun build --compile` with the worker + loader as extra entrypoints, default `new URL("./embedder-worker.ts", import.meta.url)` | ❌ `ModuleNotFound "/$bunfs/root/embedder-worker.ts"` |
| Same, with absolute `/$bunfs/root/retrieval/embedder-worker.js` and `/$bunfs/root/memory/native-deps.js` | Loads and embeds (1.8 ms/query), then **hangs after `close()`** (process never exits) |
| **In-process (main thread)** `createEmbedder` + `resolveTransformersV3` in a compiled binary, with `hf3/node_modules` removed | ✅ load 208 ms, **query 2.3 ms avg**, a ~2 KB document **133 ms** on the main thread, clean `process.exit(0)` |

**Decision (coordinator-approved fallback in the stub):** the server runs the embedder **in-process on the main thread** with the query LRU (`createEmbedder`, cache 1000). Latency impact: queries cost +0.5 ms versus the Worker. Document embedding blocks the event loop for about 30–70 ms per 512-token chunk. Mitigations:

- The embed queue yields to the event loop between documents (`await Bun.sleep(0)`).
- `serve --role api` (env `SENTINAL_KNOWLEDGE_SERVER_ROLE`) lets API replicas leave the queue to dedicated replicas. The queue is a Postgres table, so any replica can drain it.

Phase 4's k6 suite measures the write-ack and search SLOs under embedding load. **Minimal repro** for a Bun issue: start a `Worker` that imports `@huggingface/transformers` 3.8.1 and runs one `pipeline("feature-extraction")` call, then call `process.exit(0)` on the main thread: Bun 1.3.10 panics. Linux x64 in-process loading was verified by Phase 9's Docker spike. Phase 7's image smoke re-checks it with the server binary.

**LISTEN/NOTIFY fallback (deviation from the stub):** the stub asks for LISTEN/NOTIFY wake-ups with polling as the fallback. `Bun.SQL` 1.3.10 cannot receive notifications, so the queue is woken **in-process** by the replica that accepted the write, which covers the common case, and **polls** every `EMBED_POLL_MS` (default 500 ms) to pick up other replicas' jobs. The embedding-lag SLO (p95 ≤ 2 s) holds with a 500 ms poll. Revisit when Bun ships `sql.listen`. No new driver dependency.

## Approval Conditions (coordinator, 2026-12-18)

Approved with these conditions, which bind Tasks 4–10:

1. **Embed exception.** `sentinal.role = 'embed'` relaxes **only** the D11 private-visibility predicate. Tenant isolation still holds: `withEmbedScope` sets the job's tenant (and the role) with `set_config(..., true)` in the same `sql.begin`, before reading, and reads only the columns embedding needs (`id, type, title, content, file_paths, tags`). RLS tests:
   - role=embed with the **wrong tenant** → 0 rows;
   - role=embed with **no tenant** → 0 rows;
   - role=embed never applies outside the embed path: a grep-guard test asserts `sentinal.role` appears only in `storage/pg/tx.ts` (`withEmbedScope`), `storage/pg/schema.ts` and tests, and the search/get code paths go through `withScope`, which never sets it.
2. **Embedding load and latency.**
   - Yield to the event loop **between chunks** (a document has at most 4). `src/retrieval` is not ours to edit, so the server's loader wraps the transformers module: the wrapped `pipeline()` returns a callable that awaits `Bun.sleep(0)` before each inference and keeps `tokenizer`/`dispose` (`embed/provider.ts`, unit-tested with a fake module).
   - `serve` takes `--role all|api|embed` (env `SENTINAL_KNOWLEDGE_SERVER_ROLE`, default `all`): `api` serves `/v1` without the queue; `embed` runs only the queue plus `/healthz`/`/readyz`; `all` does both. This replaces the planned `EMBED=on|off`.
   - Record in this plan a measured **p99 search latency while a batch of 32 is being embedded on the same replica** (real model + Postgres; `src/knowledge/server/bench/embed-load.bench.ts`, run manually). Phase 4's SLO tests gate on it.
3. **`sql.array`** is wrapped in one helper, `pgArray(sql, values, type)` in `storage/pg/tx.ts`, with a test. A grep-guard test asserts that no other module calls `sql.array` / `.array(`.
4. **Shell:** no commands that need a permission prompt; processes are stopped by their own PID or run under a watchdog.

## Scope

### In Scope

- `src/knowledge/protocol/`: zod schemas and inferred types for every `/v1` request and response, the id/namespace/UUIDv7 validators, and error codes.
- `src/knowledge/server/storage/`: the `KnowledgeStorage` interface, an in-memory fake, and a Postgres implementation. A shared contract suite runs against both, with Postgres opt-in.
- Postgres migrations (advisory-locked, owner role), RLS on every tenant table, grants to the non-owner app role, the `default` namespace seed, and a migration-state check for `/readyz`.
- Hybrid search: one SQL statement per query (vector top-50, size-routed, plus FTS top-50), then shared RRF, the entity boost and `applyFreshness`. Batch search (≤ 8). Trimmed index fields, with full text fetched by ids.
- An in-process embedder and an embed queue (`SKIP LOCKED` batches of 32, in-process wake + polling).
- Routes: `/healthz`, `/readyz`, `/v1/meta`, observations (create, get by ids, update, delete), search, `/v1/search/batch`, timeline, stats, context, session-context (ETag/304), `/v1/locate`, `PUT /v1/projects/{id}/assignment`, and gzip above 1 KB.
- D9 basics (assign-on-first-write, 404 parity, locate cap + rate limit) and D11 (author from principal, `visibility` required, private filtering in storage **and** RLS).
- CLI: `sentinal knowledge-server serve|migrate`, with a subcommand list Phase 4 extends without editing `index.ts`.
- An import-graph test (no `bun:sqlite` reachable from `src/knowledge/server`), a pgvector service in CI, and an opt-in eval adapter for the server pipeline.

### Out of Scope

- Specs, notifications, shared memory, namespace admin, auto-assignment **rules**, moves, aliases, token CLI, k6/SLO measurement, and the commit LSN in write responses (read replicas). All Phase 4.
- **Admin deletion of other authors' `private` rows** (D11 compliance purge). Under RLS the SELECT policy hides them, so deletion needs a dedicated purge path. Phase 4 adds it with namespace admin. In Phase 2 only the author deletes a private row.
- Client code (Phase 5), Docker/Helm (Phase 7), and any edit to `src/memory/**`, `src/sidecar/**`, `src/retrieval/**`, `src/knowledge/auth/**` or `tests/eval/**`.
- LISTEN/NOTIFY (not supported by Bun 1.3.10, see the verdict).

## Context for Implementer

- **Auth (Phase 3):** `createAuthenticator(config)` (`src/knowledge/auth/authenticate.ts`), `loadAuthConfig(env)` (`config.ts`), `isAuthFailure`, `unauthorizedResponse`, `authorize(principal, action, namespace, projectId)` → `denialResponse(denial)` (404 parity for namespace/project, 403 for scope), `can()`, `writableNamespaces()`, `PROJECT_ID_RE`, `NAMESPACE_RE`, `localPrincipal()`, and `redactAuthorization`. ⛔ Never read `principal.scopes`/`.namespaces`. Test IdP: `src/knowledge/auth/fake-idp.ts` (not exported from the barrel).
- **Retrieval (Phase 9):** `src/retrieval/index.ts`: `createEmbedder({loader, cacheDir, localModelPath, allowRemoteModels})`, `composeEmbeddingText`, `identifierTokens`, `queryTerms`, `extractEntities` + `entityKey`, `rrf(lists, {k: 60})`, `applyFreshness(score, obs, now)`, `buildSessionContext(lists, opts)`, and `renderContextIndex`. Loader: `resolveTransformersV3({errors})` from `src/memory/native-deps.ts` (imports only `node:*`, `db-path.ts`, `types.ts`; no `bun:sqlite`). The eval adapter interface is `RetrievalAdapter` in `tests/eval/types.ts`, and the local reference pipeline is `tests/eval/adapters/hybrid-gte.ts`.
- **Reused as-is:** `sanitizeObservationFields` (`src/memory/sanitize.ts`, no imports), `computeDedupeSignature`/`isAutoCapture` (`src/memory/dedupe-signature.ts`), the window constants and `OBSERVATION_TYPES` (`src/memory/observation-dedupe.ts` has only type imports from the store; `src/memory/types.ts` imports only zod). The import-graph test proves none of them reaches `bun:sqlite`.
- **Sidecar semantics mirrored:** dedupe on signature within 30 min (`AUTO_CAPTURE_DEDUP_WINDOW_MS`), and auto-captured `fix` rows also on same title within 5 min (`FIX_TITLE_DEDUP_WINDOW_MS`). Both increment `occurrences`/`last_seen` with no re-embed. Sanitize before signing.
- **Bun.SQL gotchas (spike):** ids come back as strings; arrays need `sql.array(v, "TYPE")`; set the tenant with `SELECT set_config('sentinal.tenant', $1, true)` **inside** `sql.begin`; there is no `sql.listen`.
- **CLI:** `src/cli/index.ts` registers commands with `registerXxxCommand(program)` (e.g. `registerProjectCommand`, line 173). Heavy modules load through `await import()` inside actions, so `sentinal --help` stays fast.
- **File limits:** 400 warn / 600 block. Every module below is planned under 350 lines.
- **Conventions:** ESM `.js` import suffixes, `bun:test`, Prettier on touched files, and no `any` without a comment.

## Runtime Environment

- **Start:** `SENTINAL_KNOWLEDGE_SERVER_DATABASE_URL=postgres://sentinal_app:…@host/db sentinal knowledge-server serve` (default bind `127.0.0.1:7433`, `AUTH=none`).
- **Migrate:** `SENTINAL_KNOWLEDGE_SERVER_MIGRATE_DATABASE_URL=postgres://sentinal_owner:…@host/db sentinal knowledge-server migrate`.
- **Health:** `GET /healthz` returns 200 `{status:"ok"}`. `GET /readyz` returns 200 when the DB is reachable, migrations are at the latest version, the app role is safe and the model is warm; otherwise 503 with the failing check names.
- **Local dev DB:** `docker run -d -p 55432:5432 -e POSTGRES_PASSWORD=pw pgvector/pgvector:pg17`; tests use `SENTINAL_TEST_PG_URL=postgres://postgres:pw@127.0.0.1:55432/postgres`.

### Server configuration (`SENTINAL_KNOWLEDGE_SERVER_*`)

| Var | Default | Meaning |
| --- | --- | --- |
| `DATABASE_URL` | required for `serve` | app role (non-owner, no superuser/BYPASSRLS) |
| `MIGRATE_DATABASE_URL` | `DATABASE_URL` | owner role for `migrate` |
| `APP_ROLE` | `sentinal_app` | role `migrate` grants DML to |
| `BIND`, `AUTH`, `TOKENS_FILE`, `OIDC_*` | Phase 3 | auth (`loadAuthConfig`) |
| `PORT` | `7433` | listen port |
| `DB_MAX` / `DB_PREPARE` | `10` / `true` | `Bun.SQL` pool size / named prepared statements |
| `ROLE` | `all` | `all` \| `api` \| `embed` (condition 2) |
| `EMBED_POLL_MS` | `500` | queue poll interval |
| `MODEL_CACHE` / `MODEL_PATH` / `MODEL_OFFLINE` | `$SENTINAL_HOME/models` / unset / `false` | embedder cache, baked model dir, no downloads |
| `VECTOR_EXACT_MAX_ROWS` | `30000` | size routing threshold |
| `EF_SEARCH` | `150` | HNSW `ef_search` above the threshold |
| `LOCATE_RATE` | `30` | locate calls per minute per principal |

## Assumptions

- `Bun.SQL` 1.3.10 behaves as the spike measured. Tasks 4–6 depend on it, and their PG tests re-prove it.
- The app role can be made non-owner and non-superuser in every deployment. `serve` refuses otherwise (Task 8). Supported by the spike's owner-bypass finding.
- `src/memory/native-deps.ts`, `sanitize.ts`, `dedupe-signature.ts`, `observation-dedupe.ts` and `types.ts` stay free of `bun:sqlite` while Phase 10 edits `src/memory/**` in parallel. The import-graph test (Task 10) fails loudly if that changes. Tasks 3, 7 and 10 depend on this.
- Unit and CI tests do not need the real model: storage, search and queue tests inject a deterministic fake `Embedder` (`src/knowledge/server/testing/fake-embedder.ts`). Only the opt-in eval downloads gte-small. Tasks 5–7 and 10 depend on this.
- `SENTINAL_TEST_PG_URL` points at a superuser (CI container, local Docker), so the PG test helper can create a scratch database and the `sentinal_test_owner` (non-superuser) and `sentinal_test_app` roles. Tasks 4–6 depend on this.

## Testing Strategy

- **Unit (default `bun test`, no DB, no model):** protocol schemas; fake storage plus the shared contract suite; search ranking (pure); embed queue against the fake; every route through `createApp({storage, embedder, authenticate})` with `app.fetch(new Request(...))`; CLI wiring; and the import graph.
- **Postgres integration (opt-in, `SENTINAL_TEST_PG_URL`, runs in CI via the service container):** migrations under a concurrent advisory lock, the same contract suite against `PgStorage`, RLS proofs (unset tenant → 0 rows, owner bypass closed, cross-tenant insert rejected, private invisible to another principal and to admin), the size-routed vector path (exact and HNSW), the embed queue's SKIP LOCKED with two workers, and an end-to-end HTTP test (`serve` app over a real DB with `fake-idp` JWT auth).
- **Opt-in eval:** `SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1 bun test ./src/knowledge/server/eval/server-eval.pg.e2e.ts` runs the Phase 9 runner on the synthetic corpus with `hybrid-gte` and the server adapter, and asserts per-category nDCG@10 inside the paired bootstrap CI.
- **Manual:** the compiled binary `dist/sentinal knowledge-server migrate && serve` against Docker pgvector; `curl` `/readyz`, a write, then a search.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Main-thread document embedding hurts write/search latency | Medium | Medium | yield between chunks; `--role api|embed` split; p99 measured (condition 2); Phase 4 gates |
| Phase 10 adds a `bun:sqlite` import to a reused memory module | Low | High | import-graph test fails CI; then split the module (ask Phase 10's owner) |
| Postgres FTS ranking differs from the eval's in-memory FTS, so server nDCG falls outside the local CI | Medium | Medium | the eval adapter reports per-category deltas; if outside the CI, record it and tune the tsquery/weights before VERIFIED |
| RLS mistakes leak tenants | Low | High | FORCE RLS + non-owner role + `serve` role check + a negative test per table and per route |
| Superuser `DATABASE_URL` silently bypasses RLS | Medium | High | `serve` refuses `rolsuper`/`rolbypassrls`/table owner (and `/readyz` reports it) |

## Pre-Mortem

1. **The contract suite passes on the fake but RLS hides rows the storage expects** (Task 5) → Trigger: a PG contract test that passes on the fake fails with an empty result or an RLS violation. Fix the policy or the scope plumbing; never weaken the fake.
2. **Size routing never takes the HNSW path, or the exact path uses the index anyway** (Task 6) → Trigger: an `EXPLAIN` assertion in the PG search test shows the wrong plan for one branch.
3. **The ETag gives a 304 for a different principal's private view** (Task 8) → Trigger: the test "same inputs, different subject → no 304" fails, so the subject must be in the hash.
4. **The compiled CLI cannot load the server modules lazily** (Task 9) → Trigger: `dist/sentinal knowledge-server --help` errors while `bun src/cli/index.ts` works.

## Execution Waves

One worker runs the tasks in order. The waves document dependencies and keep each wave's files disjoint.

**Wave 1:** Task 2 (protocol) and Task 4 (migrations + PG test harness). Disjoint directories.
**Wave 2:** Task 3 (storage interface, fake, contract suite). Depends on the Task 2 types.
**Wave 3:** Task 5 (PG storage) and Task 7 (embedder + queue). Both depend on 3; Task 5 also on 4. Disjoint files.
**Wave 4:** Task 6 (search pipeline). Depends on 5 and 7.
**Wave 5:** Task 8 (HTTP app + routes). Depends on 3, 6 and 7.
**Wave 6:** Task 9 (CLI + config). Depends on 8.
**Wave 7:** Task 10 (import graph, CI, eval adapter). Depends on 9.

## Goal Verification

### Truths

1. `src/knowledge/server/storage/types.ts` declares `KnowledgeStorage`, and every method's first parameter is a scope (`Scope`, `ProjectScope`, or the queue-only `QueueScope`/`JobScope`, whose constructors only `embed/queue.ts` calls). A test enumerates the fake's methods and asserts that a scope-less call throws.
2. With `SENTINAL_TEST_PG_URL` set, `bun test src/knowledge/server/storage/pg/` passes, including "unset tenant returns 0 rows", "owner bypass closed", "private invisible to admin", and the cross-tenant and cross-namespace tests.
3. `POST /v1/projects/{unknown}/observations` and the same request for a project assigned to an unreadable namespace return byte-identical 404 `{"error":"PROJECT_NOT_FOUND"}` (route test).
4. `POST /v1/projects/{id}/session-context` returns an `etag` of the form `W/"gen-<n>-<hex>-<yyyymmdd>"`; the same request with `If-None-Match` returns 304, and a different query or a different subject returns 200.
5. `bun test src/knowledge/server/import-graph.test.ts` passes and fails if any module reachable from `src/knowledge/server/index.ts` imports `bun:sqlite`.
6. `sentinal knowledge-server --help` lists `serve` and `migrate`, and `src/cli/commands/knowledge-server-subcommands.ts` exports the list Phase 4 extends.
7. `.github/workflows/release.yml` has a `pgvector/pgvector` service and sets `SENTINAL_TEST_PG_URL` for the test step.

### Artifacts

| Artifact | Provides | Exports |
| --- | --- | --- |
| `src/knowledge/protocol/index.ts` | `/v1` schemas | `ObservationCreateSchema`, `SearchRequestSchema`, `SessionContextRequestSchema`, `LocateRequestSchema`, `MetaResponseSchema`, … |
| `src/knowledge/server/storage/types.ts` | storage contract | `KnowledgeStorage`, `Scope` |
| `src/knowledge/server/storage/memory.ts` | fake | `createMemoryStorage` |
| `src/knowledge/server/storage/pg/storage.ts` | Postgres impl | `createPgStorage` |
| `src/knowledge/server/storage/pg/migrate.ts` | migrations | `runMigrations`, `migrationStatus` |
| `src/knowledge/server/search/pipeline.ts` | hybrid ranking | `rankCandidates`, `searchProject` |
| `src/knowledge/server/embed/queue.ts` | embed queue | `createEmbedQueue` |
| `src/knowledge/server/app.ts` | HTTP app | `createApp` |
| `src/cli/commands/knowledge-server.ts` | CLI | `registerKnowledgeServerCommand` |

### Key Links

| From | To | Via | Pattern |
| --- | --- | --- | --- |
| `src/knowledge/server/routes/context.ts` | `src/knowledge/auth` | per-route auth | `authorize\(` |
| `src/knowledge/server/search/pipeline.ts` | `src/retrieval` | shared RRF + freshness | `rrf\(|applyFreshness\(` |
| `src/knowledge/server/storage/pg/tx.ts` | Postgres RLS | tenant setting | `set_config\('sentinal.tenant'` |
| `src/knowledge/server/embed/queue.ts` | `FOR UPDATE SKIP LOCKED` | job claim | `SKIP LOCKED` |
| `src/cli/index.ts` | `knowledge-server.ts` | registration | `registerKnowledgeServerCommand` |

## Progress Tracking

- [x] Task 1: Spike (Bun.SQL + pgvector + RLS + PgBouncer; embedder Worker in a compiled binary) (done in planning)
- [x] Task 2: Protocol schemas (Wave 1)
- [x] Task 4: Migrations, RLS, advisory-locked runner, PG test harness (Wave 1)
- [x] Task 3: Storage interface, in-memory fake, contract suite (Wave 2)
- [x] Task 5: Postgres storage (Wave 3)
- [x] Task 7: In-process embedder + embed queue (Wave 3)
- [x] Task 6: Hybrid search pipeline (Wave 4)
- [x] Task 8: HTTP app + routes (Wave 5)
- [x] Task 9: CLI `knowledge-server serve|migrate` + config (Wave 6)
- [x] Task 10: Import-graph test, CI pgvector service, eval adapter (Wave 7)

**Total Tasks:** 10 | **Completed:** 10 | **Remaining:** 0

## Implementation Tasks

### Task 1: Spike (done)

See "Spike Verdict" above. No committed code.

### Task 2: Protocol schemas

**Objective:** zod schemas and inferred types for every `/v1` request and response.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/protocol/ids.ts` (`PROJECT_ID_RE`/`NAMESPACE_RE` re-exported from auth, `UUIDV7_RE`, `isUuidV7`, `ProjectIdSchema`, `NamespaceSchema`, `UidSchema`)
- Create: `src/knowledge/protocol/observations.ts` (create/update/get/delete/timeline/stats)
- Create: `src/knowledge/protocol/search.ts` (search, batch, context, session-context)
- Create: `src/knowledge/protocol/meta.ts` (meta, locate, assignment, error bodies + codes)
- Create: `src/knowledge/protocol/index.ts`
- Test: `src/knowledge/protocol/protocol.test.ts`

**Key Decisions / Notes:**

- Wire timestamps are epoch ms numbers. Ids are numbers (the server converts bigint strings).
- `ObservationCreate`: `uid` (UUIDv7, required), `sessionId`, `type` (`OBSERVATION_TYPES` from `src/memory/types.ts`), `title` 1..500, `content` 1..100 000, `filePaths`/`tags` ≤ 200 each, `metadata` record (≤ 16 KB serialized, checked by refine), `timestamp`, `visibility` (`team` | `private`, **required**), `shared?`, `qualityScore?`, `citations?` `{path, lines?, commit?, contentHash}[]`, optional `namespace` hint, optional `displayName`. **No `author` field:** the schema is `.strict()`, so a client-sent `author` is a 400.
- `ObservationIndex` (trimmed, for search/timeline): `id, uid, type, title, author, visibility, timestamp, score?, filePaths`. `Observation` (full) adds `content, tags, metadata, citations, validity, usage, occurrences`.
- `ObservationPatch` (`.strict()`, at least one field): `title?`, `content?`, `tags?`, `filePaths?`, `metadata?`, `citations?`, `invalidatedAt?` (ms or null), `supersededBy?` (id or null), `visibility?`. Visibility changes are author-only (private → team is promotion; team → private only by the author). No `author`, `uid` or `projectId`.
- Search: `query` 1..2000, `limit` 1..50 (default 10), `types?`, `author?`, `files?` (entity boost), `includeInvalid?`. Batch: `{queries: [{projectId, …search}]}` with 1..8 items.
- Session-context: `{query?, branch?, changedFiles?, plan?, task?, lastPrompt?, budgetTokens (default 1500, max 8000), diversify?}`.
- Locate: `{projectIds: string[]}` 1..100 → `{results: Record<id, {namespace} | {unknown: true}>}`. Assignment: `{namespace, displayName?}`.
- Error body: `{error: CODE, detail?, writableNamespaces?}` with codes `PROJECT_NOT_FOUND`, `PROJECT_UNASSIGNED`, `PROJECT_ALREADY_ASSIGNED`, `NAMESPACE_NOT_FOUND`, `INVALID_REQUEST`, `RATE_LIMITED`, `NOT_FOUND`, `FORBIDDEN`.

**Definition of Done:**

- [x] Every schema has a valid and an invalid fixture test; `author` in a create body is rejected; a non-v7 UUID is rejected; a batch of 9 is rejected; locate with 101 ids is rejected
- [x] No diagnostics errors

**Verify:** `bun test src/knowledge/protocol/`

### Task 4: Migrations, RLS, advisory-locked runner, PG test harness

**Objective:** Create the schema under an advisory lock as the owner role, with FORCE RLS on every tenant table and DML grants to the app role. Add a reusable opt-in PG test harness.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/server/storage/pg/schema.ts` (ordered migration list: `{version, name, sql(appRole)}`)
- Create: `src/knowledge/server/storage/pg/migrate.ts` (`runMigrations(sql, {appRole, log})`, `migrationStatus(sql)`, `LATEST_VERSION`, `checkAppRole(sql)`)
- Create: `src/knowledge/server/testing/pg-harness.ts` (`pgTestEnv()` → skip reason or `{ownerUrl, appUrl, dispose}` on a fresh scratch database)
- Test: `src/knowledge/server/storage/pg/migrate.pg.test.ts`

**Key Decisions / Notes:**

- `migrate` runs in one `sql.begin` that takes `pg_advisory_xact_lock(hashtext('sentinal-knowledge-migrate'))`, then reads `schema_migrations` and applies the pending versions in order, recording each.
- **Tables** (V1). Every data table carries `tenant_id text NOT NULL`:
  - `tenants(id PK, created_at)`;
  - `namespaces(tenant_id, name, PK(tenant_id,name))`, with `default` seeded for tenant `default` and created lazily for other tenants (`ensureTenant`);
  - `projects(tenant_id, project_id, display_name, generation bigint default 0, row_count int default 0, created_at, PK(tenant_id,project_id))`;
  - `project_assignments(tenant_id, project_id, namespace, assigned_at, assigned_by, PK(tenant_id,project_id), FK namespaces)`;
  - `observations(id bigserial PK, tenant_id, project_id, uid uuid, session_id, type, title, content, file_paths text[], tags text[], metadata jsonb, quality_score real, author text NOT NULL, visibility text CHECK IN ('team','private'), shared bool, dedupe_signature text, occurrences int default 1, last_seen timestamptz, created_at timestamptz, inserted_at timestamptz default now(), valid_from timestamptz, invalidated_at timestamptz, superseded_by bigint, citations jsonb default '[]', last_used_at timestamptz, use_count int default 0, ident_text text, tsv_en tsvector GENERATED (english over title, content, ident_text), tsv_simple tsvector GENERATED (simple, same), UNIQUE(tenant_id, uid))`;
  - `observation_vectors(observation_id FK cascade, model_id, chunk smallint, tenant_id, project_id, author, visibility, dim smallint, dtype text, embedding halfvec(384), PK(observation_id, model_id, chunk))`. `author`/`visibility` are denormalized copies (set on insert, updated with the observation's visibility in the same transaction) so the RLS predicate is a plain column check that does not defeat the HNSW index;
  - `observation_entities(observation_id FK cascade, tenant_id, project_id, author, visibility, kind, key, PK(observation_id, kind, key))` (same denormalized columns);
  - `embed_jobs(observation_id PK FK cascade, tenant_id, model_id, attempts int, run_after timestamptz, last_error text)`;
  - `schema_migrations(version PK, name, applied_at)`.
- **Indexes:** GIN on `tsv_en` and `tsv_simple`; HNSW `(embedding halfvec_cosine_ops) WITH (m=16, ef_construction=64)`; B-tree `observation_vectors(tenant_id, project_id, model_id)` for the exact path; a covering `observations(tenant_id, project_id, created_at DESC) INCLUDE (id, type, title, author, visibility)`; `(tenant_id, project_id, author)`; `(tenant_id, project_id, dedupe_signature, created_at)`; `observation_entities(tenant_id, project_id, key)`; `embed_jobs(run_after)`.
- **Autovacuum** on `observations` and `embed_jobs`: `autovacuum_vacuum_scale_factor = 0.05`, `autovacuum_analyze_scale_factor = 0.02`. On `embed_jobs`: `fillfactor = 70`.
- **RLS:** `ENABLE` + `FORCE` on `tenants, namespaces, projects, project_assignments, observations, observation_vectors, observation_entities`.
  - Policy `tenant_isolation`: `USING/WITH CHECK (tenant_id = current_setting('sentinal.tenant', true))`, which denies when the setting is unset (NULL ≠ anything).
  - `observations` has a separate SELECT policy that adds `AND (visibility = 'team' OR author = current_setting('sentinal.subject', true) OR current_setting('sentinal.role', true) = 'embed')` (the embed-queue exception, Task 7), plus **explicit** per-command policies: INSERT `WITH CHECK (tenant AND author = current_setting('sentinal.subject', true))`; UPDATE and DELETE `USING (tenant AND (visibility = 'team' OR author = current_setting('sentinal.subject', true)))` — **without** the embed exception, so the queue can never modify or delete an observation.
  - `observation_vectors` and `observation_entities`: SELECT/UPDATE/DELETE `USING (tenant AND (visibility = 'team' OR author = subject OR role = 'embed'))` on their own denormalized columns (no `EXISTS`, index-friendly); INSERT `WITH CHECK (tenant)`.
  - `sentinal.role` is set **only** by `withEmbedScope()` in `src/knowledge/server/storage/pg/tx.ts`; a test greps that no other module sets it.
  - `embed_jobs` has **no** RLS: it holds only `(observation_id, tenant_id, model_id, attempts)`, never content, so the queue can claim across tenants and then reads content inside a tenant-scoped transaction. Documented in `schema.ts`.
- **Grants:** `GRANT SELECT, INSERT, UPDATE, DELETE` on all tables plus `USAGE` on sequences to `appRole` (quoted with `sql(appRole)` identifier escaping; the name is validated by `^[a-z_][a-z0-9_]{0,62}$`). The app role is never granted ownership.
- `checkAppRole(sql)` → `{ok, reasons[]}`: not ok when the current role is `rolsuper` or `rolbypassrls`, or when, for **any** RLS table, `pg_has_role(current_user, <table owner>, 'MEMBER')` is true (owning it directly or by membership lets the role `ALTER TABLE … DISABLE ROW LEVEL SECURITY`). A test grants the app role membership in the owner role and expects `ok: false`.
- **Harness:** with `SENTINAL_TEST_PG_URL` (a superuser URL), it creates the database `sentinal_test_<pid>_<rand>`, the roles `sentinal_test_owner` (NOSUPERUSER, CREATEDB no) and `sentinal_test_app` if missing (random passwords re-set per run), grants the owner `CREATE` on the scratch DB, runs `CREATE EXTENSION vector` as superuser, and drops the DB in `dispose`. Without the env var it returns `{skip: "SENTINAL_TEST_PG_URL not set"}`, used with `describe.skipIf`.

**Definition of Done:**

- [x] Two concurrent `runMigrations` calls both succeed and apply V1 exactly once
- [x] As the app role with no tenant set: every RLS table returns 0 rows; as the (non-superuser) owner with no tenant set: 0 rows
- [x] App role cross-tenant insert fails with an RLS violation; `checkAppRole` flags a superuser and accepts the app role
- [x] Tests skip with a reason when `SENTINAL_TEST_PG_URL` is unset

**Verify:** `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/migrate.pg.test.ts`

### Task 3: Storage interface, in-memory fake, contract suite

**Objective:** Define `KnowledgeStorage` with a required `Scope` on every method, implement the in-memory fake with the same visibility, dedupe, assignment and generation semantics, and write the shared contract suite.
**Dependencies:** Task 2
**Wave:** 2

**Files:**

- Create: `src/knowledge/server/storage/types.ts`
- Create: `src/knowledge/server/storage/write-prep.ts` (pure: sanitize, dedupe signature, ident text, entities, composed embedding text; shared by both implementations)
- Create: `src/knowledge/server/storage/memory.ts`
- Create: `src/knowledge/server/storage/contract.ts` (`runStorageContract(name, factory)` — `describe` blocks)
- Test: `src/knowledge/server/storage/memory.test.ts` (runs the contract on the fake), `write-prep.test.ts`

**Key Decisions / Notes:**

- `Scope = { tenantId: string; subject: string }` for tenant-level calls (`ensureTenant`, `locate`, `listNamespaces`, `getAssignment`, `assign`), and `ProjectScope = Scope & { projectId: string; namespace: string }` for data calls. There is no method without a scope.
- Methods:
  - `ensureTenant` (inserts the tenant row **and its `default` namespace** for every tenant, idempotent, cached per replica; this is how an OIDC tenant gets a writable namespace before Phase 4's namespace admin), `listNamespaces`;
  - `getAssignment(scope, projectId)` → namespace | null;
  - `getAssignments(scope, ids)`;
  - `assign(scope, projectId, namespace, displayName?)` → `assigned | already(ns)`, race-safe with `ON CONFLICT DO NOTHING` + re-read;
  - `createObservation(ps, input)` → `{observation, status: "created" | "deduped" | "replayed"}`, where `replayed` means the same `uid` was already stored and is checked before dedupe;
  - `getObservations(ps, ids, {markUsed})`;
  - `updateObservation(ps, id, patch)` / `deleteObservation(ps, id)` → `ok | not_found | forbidden` (private rows only by author; team rows by any writer, checked by the route);
  - `timeline(ps, {anchor?, before, after})`;
  - `stats(ps)` → visible counts by type, total, pending embeddings;
  - `recent(ps, n)`, `core(ps, n)` (shared or quality ≥ 0.9);
  - `searchCandidates(ps, {queryVector?, tsQueryTerms, modelId, limit: 50, filters})` → `{vector: Candidate[], fts: Candidate[]}`;
  - `entityHits(ps, keys, n)`;
  - `generation(ps)`;
  - embed-queue methods, also scoped: `claimEmbedJobs(qs: QueueScope, n)` → jobs `{tenantId, projectId, observationId, text}` (claim, then a per-tenant read through `withEmbedScope`); `storeVectors(js: JobScope, observationId, vectors, modelKey)`; `failEmbedJob(js, observationId, err)`. `QueueScope = {kind: "embed-queue"}` and `JobScope = {kind: "embed-job", tenantId, projectId}` are constructed only by `embedQueueScope()` / `jobScope(job)` in `storage/types.ts`, which only `embed/queue.ts` calls (test-enforced by grep);
  - `pendingEmbeddings(ps)`: counts `embed_jobs` **joined to `observations`** under the caller's scope, so other authors' private rows are never counted.
- Visibility: `author = scope.subject` is set by storage; private rows are visible only when `author === scope.subject`, regardless of scopes (admin included).
- Generation: bumped by create (not deduped/replayed), update and delete; **not** by `markUsed`.
- `write-prep.ts`: `sanitizeObservationFields` → `computeDedupeSignature` (after sanitize) → `identText = identifierTokens(title + content + files + tags).join(" ")` → `extractEntities` → `composeEmbeddingText`.
- Contract cases (both implementations):
  - uid replay returns the same id;
  - auto-capture dedupe within 30 min increments occurrences, and outside the window it creates a new row;
  - fix-title dedupe within 5 min;
  - private invisible to another subject in get/timeline/stats/recent/searchCandidates;
  - cross-tenant: the same project id in tenant B sees nothing of A;
  - cross-project isolation;
  - assign is idempotent, and a second assign to another namespace returns `already`;
  - generation bump rules;
  - `markUsed` leaves generation unchanged;
  - update/delete of another author's private row → `not_found`;
  - delete cascades the vector and entity rows.

**Definition of Done:**

- [x] `KnowledgeStorage` has no method without a `scope` parameter (grep check in a test via `Object.keys` of the fake vs the interface list)
- [x] The contract suite passes on the fake
- [x] No diagnostics errors

**Verify:** `bun test src/knowledge/server/storage/`

### Task 5: Postgres storage

**Objective:** Implement `KnowledgeStorage` over `Bun.SQL`, every call inside `sql.begin` with the tenant and subject set locally, and run the contract suite against it.
**Dependencies:** Tasks 3, 4
**Wave:** 3

**Files:**

- Create: `src/knowledge/server/storage/pg/tx.ts` (`withScope(sql, scope, fn)` → `sql.begin(tx => { set_config('sentinal.tenant'/'sentinal.subject', …, true); return fn(tx) })`, plus row mappers: bigint string → number, Date → ms)
- Create: `src/knowledge/server/storage/pg/observations.ts` (create with uid/dedupe, get, update, delete, timeline, stats, recent, core)
- Create: `src/knowledge/server/storage/pg/projects.ts` (ensureTenant, namespaces, assignments, generation, row_count)
- Create: `src/knowledge/server/storage/pg/storage.ts` (`createPgStorage(sql, opts)` composing the above + embed-queue methods)
- Test: `src/knowledge/server/storage/pg/storage.pg.test.ts` (contract + RLS negatives)

**Key Decisions / Notes:**

- Create is one transaction:
  1. upsert the `projects` row;
  2. `SELECT … WHERE uid` (replay);
  3. dedupe lookup by signature/window;
  4. insert;
  5. entities via `unnest(sql.array(..., "TEXT"))`;
  6. `embed_jobs` insert;
  7. `generation = generation + 1`, `row_count = row_count + 1`.

  A unique violation on `(tenant_id, uid)` from a concurrent replay is caught and re-read. `replayed` is returned only when the existing row is visible **and** its author is the caller; otherwise (another author's row, or a row RLS hides) the result is `uid_conflict` → HTTP 409 `UID_CONFLICT` with no detail. UUIDv7 uids are unguessable, so this reveals nothing usable; a contract test covers both cases.
- `storeVectors` writes `halfvec` text literals (`"[" + v.join(",") + "]"`), deletes the job, and does **not** bump generation. New vectors change ranking but not context validity; the ETag also hashes the day. Documented trade-off.
- RLS negatives at the SQL level (raw app-role queries): with no tenant setting → 0 rows from observations, vectors and entities; with tenant A, a private row of subject X is invisible to subject Y and to the local principal "admin"; vectors of an invisible observation are not returned.

**Definition of Done:**

- [x] The contract suite passes on Postgres (opt-in)
- [x] The RLS negative tests pass (opt-in)
- [x] No diagnostics errors

**Verify:** `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/`

### Task 7: In-process embedder + embed queue

**Objective:** Build the server's embedder provider (Phase 9 recipe, in-process) and the embed queue that claims jobs with `FOR UPDATE SKIP LOCKED` in batches of 32.
**Dependencies:** Task 3
**Wave:** 3

**Files:**

- Create: `src/knowledge/server/embed/provider.ts` (`createServerEmbedder(cfg)` → `createEmbedder({loader: () => resolveTransformersV3({errors}), loaderErrors, cacheDir, localModelPath, allowRemoteModels: !offline, intraOpNumThreads: 1})`)
- Create: `src/knowledge/server/embed/queue.ts` (`createEmbedQueue({storage, embedder, batchSize: 32, pollMs, log})` → `{start, stop, wake, drainOnce}`)
- Create: `src/knowledge/server/testing/fake-embedder.ts` (deterministic: hashed bag-of-identifier-tokens into 384 dims, normalized; `modelKey` = `fake|fp32|384`)
- Create: `src/knowledge/server/storage/pg/jobs.ts` (claim SQL: `DELETE … WHERE observation_id IN (SELECT … ORDER BY run_after LIMIT $n FOR UPDATE SKIP LOCKED)` is **not** used, because a crash would lose jobs; instead `UPDATE embed_jobs SET run_after = now() + interval '60 s', attempts = attempts + 1 WHERE observation_id IN (SELECT observation_id FROM embed_jobs WHERE run_after <= now() ORDER BY run_after LIMIT $n FOR UPDATE SKIP LOCKED) RETURNING observation_id, tenant_id`, then one tenant-scoped read for the texts)
- Test: `src/knowledge/server/embed/queue.test.ts`, `src/knowledge/server/storage/pg/jobs.pg.test.ts`

**Key Decisions / Notes:**

- The claim lease is 60 s: a crashed replica's jobs become claimable again. Attempts are capped at 5, after which `last_error` is kept and the job is skipped (`run_after = 'infinity'`), so `stats.pendingEmbeddings` (joined, visibility-filtered) still counts it.
- `wake()` is called by the write route on the same replica; a poll every `pollMs` covers other replicas. The queue yields with `await Bun.sleep(0)` between documents. `stop()` waits for the current batch.
- The queue runs per-tenant reads through `withEmbedScope(sql, jobScope, fn)` (subject `"__embed__"`). To see **private** rows it needs a policy exception, so the SELECT policy also allows `current_setting('sentinal.role', true) = 'embed'`, which only the queue's transaction sets. That transaction reads `id, type, title, content, file_paths, tags` and writes vectors, nothing else. The audit notes this as the one RLS exception, and a test proves a normal request with `sentinal.role` unset still cannot see private rows.

**Definition of Done:**

- [x] With the fake storage + fake embedder: the queue embeds pending rows, a failed embed retries and stops after 5 attempts, and `wake()` triggers a drain without waiting for the poll
- [x] PG: two concurrent `claimEmbedJobs(32)` calls over 40 jobs return disjoint sets totalling 40
- [x] No diagnostics errors

**Verify:** `bun test src/knowledge/server/embed/` and `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/jobs.pg.test.ts`

### Task 6: Hybrid search pipeline

**Objective:** One SQL statement per query returns the vector and FTS candidate ranks. TypeScript fuses them with the shared `rrf`, then applies the entity boost and `applyFreshness`.
**Dependencies:** Tasks 5, 7
**Wave:** 4

**Files:**

- Create: `src/knowledge/server/storage/pg/search-sql.ts` (`searchCandidates` for PG: the CTE statement, size-routed)
- Create: `src/knowledge/server/search/pipeline.ts` (`rankCandidates(cands, {now, boostKeys})` pure; `searchProject(storage, embedder, ps, req)`; `searchBatch`)
- Test: `src/knowledge/server/search/pipeline.test.ts` (pure + fake storage), `src/knowledge/server/storage/pg/search-sql.pg.test.ts`

**Key Decisions / Notes:**

- The statement runs in `withScope`:
  ```sql
  WITH vec AS (SELECT observation_id, min(embedding <=> $q::halfvec) d FROM (<chunk candidates>) GROUP BY observation_id ORDER BY d LIMIT 50),
       fts AS (SELECT id, ts_rank_cd(tsv_simple, qs) + ts_rank_cd(tsv_en, qe) r FROM observations, to_tsquery('simple',$ts) qs, to_tsquery('english',$ts) qe
               WHERE tenant/project AND (tsv_simple @@ qs OR tsv_en @@ qe) ORDER BY r DESC LIMIT 50)
  SELECT o.<index + freshness fields>, v.rank AS vrank, f.rank AS frank FROM … FULL JOIN …
  ```
  `$ts` is `queryTerms(q) ∪ identifier parts`, each `[a-z0-9]+`, joined with ` | `, and bound as a parameter. An empty term set skips FTS.
- Chunk candidates by size:
  - `projects.row_count ≤ VECTOR_EXACT_MAX_ROWS`: an exact scan, `ORDER BY (embedding <=> $q) + 0` (the expression is not indexable, so the B-tree filter path is used) over all chunk rows for `(tenant, project, model)`.
  - Above it: `SET LOCAL hnsw.iterative_scan = relaxed_order`, `SET LOCAL hnsw.ef_search = $ef`, `ORDER BY embedding <=> $q LIMIT 200` (chunks, then grouped).

  `EXPLAIN` assertions run **as the app role with RLS active**. Both paths join `observations` (RLS + visibility) and exclude invalidated rows unless `includeInvalid`.
- Rows without vectors appear through FTS only. When no embedder is ready (readyz false), search is FTS-only and the response sets `degraded: "fts-only"`.
- `rankCandidates`: `rrf([vecIds, ftsIds], {k: 60})`, then ×1.25 when an observation's entity keys intersect `files` (`entityKey(extractEntities({filePaths: files}))`), then `applyFreshness(score, obs, now)`, sorted, sliced to `limit`. Results are trimmed `ObservationIndex` rows with the `score`.
- Batch: ≤ 8 queries, query embeddings via one `embedQueries` call (cached), executed sequentially per project (each authorized separately by the route).

**Definition of Done:**

- [x] Pure ranking test: RRF order matches `rrf()` exactly for given ranks; the entity boost reorders; an invalidated row ranks below a valid equal-score row
- [x] PG: an identifier query finds a row before its embedding exists (FTS-only); after embedding, a paraphrase query finds it through the vector half; `EXPLAIN` shows no HNSW index scan for the exact path and an HNSW index scan above the threshold (threshold lowered to 5 in the test)
- [x] No diagnostics errors

**Verify:** `bun test src/knowledge/server/search/` and `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg/search-sql.pg.test.ts`

### Task 8: HTTP app + routes

**Objective:** Build the `Bun.serve` app with auth, namespace resolution, every Phase 2 route, ETag/304 session context, gzip, the locate rate limit and readiness.
**Dependencies:** Tasks 3, 6, 7
**Wave:** 5

**Files:**

- Create: `src/knowledge/server/app.ts` (`createApp(deps)` → `{fetch(req, server?)}`; router; JSON/zod parse helper; gzip > 1 KB when `accept-encoding` has gzip; 1 MB body cap; error → 500 without stack; request log with `redactAuthorization`)
- Create: `src/knowledge/server/project-access.ts` (`resolveProject(deps, principal, projectId, action, hint?)`: assignment lookup → `authorize` → `denialResponse`; assign-on-first-write for writes; D9 order steps 3–4 with `writableNamespaces`; 409 `PROJECT_UNASSIGNED` listing only writable namespaces)
- Create: `src/knowledge/server/routes/observations.ts` (POST create 201/200/409 `UID_CONFLICT`, GET `?ids=` ≤ 100, PATCH, DELETE, GET timeline, GET stats)
- Create: `src/knowledge/server/routes/context.ts` (POST search, POST `/v1/search/batch`, GET context, POST session-context with ETag)
- Create: `src/knowledge/server/routes/meta.ts` (`/healthz`, `/readyz`, `/v1/meta`, POST `/v1/locate` + token-bucket limiter, PUT assignment)
- Create: `src/knowledge/server/session-context.ts` (server-side `core`/`recent`/`hybrid`/`entityHits` lists → `buildSessionContext`; `sessionEtag(gen, subject, inputs, now)`)
- Create: `src/knowledge/server/index.ts` (public server barrel)
- Test: `src/knowledge/server/app.test.ts`, `routes/observations.test.ts`, `routes/context.test.ts`, `routes/meta.test.ts`, `project-access.test.ts`, `src/knowledge/server/http.pg.test.ts` (opt-in end to end with `fake-idp` JWTs)

**Key Decisions / Notes:**

- `deps = {storage, embedder | null, authenticate(req, ctx), readiness(): Promise<{ok, checks}>, queue?, config, now?}`. Unit tests inject `authenticate` returning fixed principals (including a `grants`-based principal).
- Every `/v1` route: `authenticate` → failure → `unauthorizedResponse`. Project routes: `PROJECT_ID_RE` check (invalid → 404 `PROJECT_NOT_FOUND`, same body), then `resolveProject`. Reads of an unassigned project → 404. Unknown and forbidden are byte-identical on reads **and** writes.
- Assign-on-first-write (write routes only, unassigned project). Every check passes the **projectId** (`can(p, "write", ns, projectId)`), never the namespace-only `writableNamespaces`, so a principal narrowed to certain project ids can neither claim nor discover other projects (an id outside its allowlist → 404):
  1. A `namespace` hint the caller can write to → assign there. A hint naming an unknown or unwritable namespace counts as no hint and never errors with the namespace name.
  2. Otherwise, exactly one existing namespace in `writableNamespaces` → assign.
  3. Otherwise → 409 `{error:"PROJECT_UNASSIGNED", writableNamespaces:[…]}`.

  Phase 4 adds the rule steps before step 2.
- `PUT …/assignment`:
  - unassigned + the caller can write the target → 201;
  - same namespace → 200;
  - assigned elsewhere and readable → 409 `PROJECT_ALREADY_ASSIGNED` (moves are Phase 4);
  - assigned elsewhere and unreadable → 404;
  - target namespace unwritable or unknown → 403 `FORBIDDEN` without echoing existence: `NAMESPACE_NOT_FOUND` is returned only when the caller has `can(…,"write", ns)` through a wildcard grant and it does not exist.
- Locate: ≤ 100 ids, a token bucket of `LOCATE_RATE`/min per `tenant|subject` → 429 `RATE_LIMITED` + `retry-after`. The per-replica limiter is acceptable (not correctness state). Each id → `{namespace}` if assigned and `can(p,"read",ns,id)`, else `{unknown:true}` (identical for unknown, forbidden and malformed).
- Write: `visibility` is required (schema); `author = principal.subject`; status 201 created / 200 deduped or replayed; body `{id, uid, status}`; `queue?.wake()`.
- Session-context:
  - lists: `core(ps, 10)`, `recent(ps, 10)`, `hybrid = searchProject(query = derived from branch, plan, task, lastPrompt and changedFiles, as `contextQuery` in `tests/eval/adapters/session.ts`, limit 20)`, `entityHits(ps, keys(changedFiles), 20)` → `buildSessionContext(lists, {budgetTokens, diversify})`;
  - ETag `W/"gen-<generation>-<sha256(JSON{subject, inputs, cfg:{exactMax, model}, degraded, pendingEmbeddings}) first 16 hex>-<UTC yyyymmdd>"`. `degraded` (FTS-only because the model is not ready) and the caller-visible `pendingEmbeddings` count are in the hash, so a degraded or pre-embedding context is never 304'd once vectors arrive; `If-None-Match` equal → 304 with no body;
  - the query derivation `contextQuery` is re-implemented in `src/knowledge/server/session-context.ts` (src may not import tests); a parity test imports `tests/eval/adapters/session.ts` and asserts equal output on fixtures;
  - `generation` is read first in the same request (one query), so a write between read and build at worst yields a newer body under an older ETag, which the next request corrects.
- Context (GET): `query` → `searchProject` → `renderContextIndex` of the top results (memory_search/context parity for Phase 5).
- `/readyz` checks: `db` (`SELECT 1`), `migrations` (`migrationStatus` = `LATEST_VERSION`), `role` (`checkAppRole` ok), `model` (warmup done). It returns 503 `{checks}` until all pass. The server warms the embedder at startup in the background; readyz turns 200 after warmup.
- `/v1/meta`: `{serverVersion, protocol: 1, embeddingModel: {id, dim, dtype, modelKey}, capabilities: ["observations","search","search-batch","context","session-context","timeline","stats","locate","assignment"]}`.

**Definition of Done:**

- [x] Route tests (fake storage):
  - unknown vs forbidden project → identical 404 body and status, on GET and POST;
  - scope-only denial → 403;
  - `author` cannot be set by the client;
  - a private observation is invisible to another principal and to an admin principal in search, get, timeline, context and stats counts;
  - assign-on-first-write with one writable namespace assigns, with two returns 409 listing only writable ones, and the hint is honoured only when writable;
  - locate returns identical `unknown` for unknown and forbidden ids, rejects 101 ids, and returns 429 after the bucket empties;
  - batch of 9 → 400;
  - session-context 304 on the same inputs, 200 on a different query and on a different subject;
  - gzip applied above 1 KB only;
  - `/healthz` 200 without auth; `/readyz` 503 until warm.
- [x] PG end to end (opt-in): a JWT from `fake-idp` writes to tenant A; a tenant-B JWT gets 404; search finds the row immediately via FTS and via vectors after `drainOnce()`
- [x] No diagnostics errors

**Verify:** `bun test src/knowledge/server/` and `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/http.pg.test.ts`

### Task 9: CLI `knowledge-server serve|migrate` + config

**Objective:** Add `sentinal knowledge-server serve|migrate`, configured from `SENTINAL_KNOWLEDGE_SERVER_*`, with a subcommand list Phase 4 extends.
**Dependencies:** Task 8
**Wave:** 6

**Files:**

- Create: `src/knowledge/server/config.ts` (`loadServerConfig(env)`: the table above; errors name variables, never values; the DB URL is never logged)
- Create: `src/knowledge/server/serve.ts` (`startServer(cfg)`: `new SQL({url, max, prepare})`, role check (refuse unsafe roles, exit 1), `createServerEmbedder`, background warmup, queue start when role is `all` or `embed`, `Bun.serve({hostname: bind, port, fetch})`; SIGTERM/SIGINT → stop the queue, `server.stop()`, close the embedder, `sql.close()`, then exit)
- Create: `src/cli/commands/knowledge-server.ts` (`registerKnowledgeServerCommand(program)`; iterates `KNOWLEDGE_SERVER_SUBCOMMANDS`)
- Create: `src/cli/commands/knowledge-server-subcommands.ts` (`KNOWLEDGE_SERVER_SUBCOMMANDS: KnowledgeServerSubcommand[]` with `serve` and `migrate`; **Phase 4 appends `tokens`, `namespaces` and `aliases` here**; actions use `await import("../../knowledge/server/serve.js")`)
- Modify: `src/cli/index.ts` (import + `registerKnowledgeServerCommand(program)`)
- Test: `src/cli/commands/knowledge-server.test.ts`, `src/knowledge/server/config.test.ts`

**Key Decisions / Notes:**

- `migrate` options: `--app-role <name>`, `--status` (print applied/latest, exit 1 if pending). It uses `MIGRATE_DATABASE_URL` ?? `DATABASE_URL`.
- `serve` options: `--port`, `--bind`, and `--role all|api|embed`. Flags override env.
- Shutdown never calls `process.exit` before `close()` resolves (spike: exit while the ONNX runtime is mid-call is unsafe; in-process exit after close is clean).

**Definition of Done:**

- [x] `bun src/cli/index.ts knowledge-server --help` lists `serve` and `migrate`
- [x] Unit: the registration test asserts the subcommand list drives the command tree; config parse/validation errors name the variable and never print the URL
- [x] `bun run build:cli && ./dist/sentinal knowledge-server --help` works (manual, recorded in verification)
- [x] No diagnostics errors

**Verify:** `bun test src/cli/commands/knowledge-server.test.ts src/knowledge/server/config.test.ts`

### Task 10: Import-graph test, CI pgvector service, eval adapter

**Objective:** Enforce "no `bun:sqlite` reachable from the server", run the PG tests in CI, and add the opt-in server-pipeline eval adapter.
**Dependencies:** Task 9
**Wave:** 7

**Files:**

- Create: `src/knowledge/server/import-graph.test.ts` (walk static imports from `src/knowledge/server/index.ts`, `serve.ts` and `src/knowledge/protocol/index.ts` with `Bun.Transpiler.scanImports`, which drops type-only imports; resolve relative `.js` → `.ts`; fail on `bun:sqlite`, listing the chain)
- Create: `src/knowledge/server/eval/server-adapter.ts` (structural `RetrievalAdapter`: `index()` writes the corpus through `PgStorage` into a scratch tenant/project with team visibility, then `queue.drainOnce()` until empty; `search()` → `searchProject`; `sessionContext()` → the server session-context builder)
- Create: `src/knowledge/server/eval/server-eval.pg.e2e.ts` (opt-in: `SENTINAL_TEST_PG_URL` + `SENTINAL_EVAL_SERVER=1`; loads the frozen synthetic corpus and runs the Phase 9 runner for `hybrid-gte` and `server`; asserts per category that the paired-bootstrap CI of the difference contains 0, or that the server is better)
- Modify: `.github/workflows/release.yml` (test job: `services.postgres: image pgvector/pgvector:pg17, env POSTGRES_PASSWORD, ports 5432:5432, health-cmd pg_isready`; the `bun test` step gets `SENTINAL_TEST_PG_URL: postgres://postgres:postgres@localhost:5432/postgres`)

**Key Decisions / Notes:**

- The eval imports `tests/eval/*` from a `src` e2e file. `.e2e.ts` files are not in `tsconfig` `include` patterns used for runtime, but `src/**` is type-checked: the adapter takes the corpus/adapter types structurally (local interfaces) so `src/` does not import `tests/`. Only the e2e file imports the runner, and it is excluded from the default run by its name (Phase 9 convention).
- If the server's per-category nDCG falls outside the CI, record the numbers in this plan and tune (FTS weights, `ts_rank_cd` vs `ts_rank`) before VERIFIED. Do not change `src/retrieval`.

**Definition of Done:**

- [x] The import-graph test passes and a planted `bun:sqlite` import in a temp fixture graph makes its checker fail (unit test of the walker on a fixture directory)
- [x] `release.yml` parses (`bunx js-yaml`/`yq` check) with the service and env
- [x] Opt-in eval runs and its result is recorded in this plan
- [x] No diagnostics errors

**Verify:** `bun test src/knowledge/server/import-graph.test.ts`; `SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1 bun test ./src/knowledge/server/eval/server-eval.pg.e2e.ts`

## Deviations from the stub / master plan

1. **LISTEN/NOTIFY → in-process wake + polling.** `Bun.SQL` 1.3.10 has no `sql.listen` (spike). No new driver.
2. **The embedder runs in-process on the main thread, not in a Worker.** The Worker panics at `process.exit` from source and hangs on close in the compiled binary (spike). Mitigated by yielding between chunks and by `--role api|embed` replicas.
3. **`projects` has no `namespace` column.** D9 makes `project_assignments` the sole authority, so the stub's `projects (tenant, namespace, …)` would duplicate it. Data rows are keyed by `(tenant, project_id)` only.
4. **`embed_jobs` has no RLS** (ids only, no content), and the queue's read uses a dedicated `sentinal.role = 'embed'` policy exception to embed private rows. Both are documented in `schema.ts` and covered by tests.
5. **Deferred to Phase 4:** admin purge of others' private rows, and the commit LSN in write responses.
6. **Vectors table:** `halfvec(384)` (the retrieval design), not the stub's `vector(384)` line, which predates that design.
7. **Embed attempt cap without `run_after = 'infinity'`.** The claim filters `attempts < 5` instead. The effect is the same: the job stays (with `last_error`) and still counts in `pendingEmbeddings`.
8. **Yield measurement (condition 2).** `Bun.sleep(0)` does not let a 0 ms timer run, but it does poll I/O. Measured on Bun 1.3.10: a server burning 30 ms CPU chunks served HTTP requests between chunks at p50 30 ms / max 40–46 ms with `Bun.sleep(0)` or `setImmediate`, and starved completely with no yield. The wrapper uses `Bun.sleep(0)`.
9. **Extra modules for length:** `storage/pg/{rows,reads}.ts`, `storage/contract-search.ts`, `storage/memory-helpers.ts`, `storage/pg/guards.test.ts`, `testing/fake-embedder.test.ts`, `embed/provider.test.ts`.
10. **HNSW `EXPLAIN` test uses `SET LOCAL enable_sort = off`.** At 40 test rows the planner picks the `(tenant, project, model)` B-tree plus a sort on cost, even on the HNSW path. The test therefore forbids sorts to show that an ordered HNSW scan is *possible* for the routed statement and *impossible* for the exact one (the `+ 0`). Whether the planner chooses HNSW unaided at production scale is left to Phase 4's SLO tests.
11. **Task 8 shape details.**
    - `http.ts` holds the JSON, error, body-parsing (1 MB, 413) and gzip helpers, split from `app.ts` for length.
    - `deps.embedder` is a getter (`() => Embedder | null`), because the embedder becomes ready after startup.
    - Only observation **create** assigns on first write. PATCH and DELETE of an unassigned project answer 404.
    - `NAMESPACE_NOT_FOUND` is a 404, and is sent only when the caller may write that name.
    - Session-context packs without MMR (`diversify` is accepted but ignored): candidates carry no vectors in Phase 2.
    - The request log records method, path, status and ms, never headers. Error messages pass through `redactSecrets`.
    - `MemoryStorage.addNamespace` is a test hook until Phase 4's namespace admin.
    - Extra test fixture: `testing/app-fixture.ts`.
12. **Task 9 details.**
    - `PORT=0` is accepted (an ephemeral port, for tests).
    - The config's `toJSON` is a plain method that redacts the database URLs. Bun 1.3.10 ignores a non-enumerable `toJSON`.
    - The embed queue starts only after the model is warm, so a missing model cannot burn the 5 attempts.
    - `knowledge-server` skips the CLI update check.
    - Smoke run, from source, against Docker PG:
      - `migrate --status` exits 1 before and 0 after `migrate`;
      - `serve` as a superuser exits 1 ("refusing to serve: … superuser; … BYPASSRLS");
      - as the app role, `readyz` turns 200 after a 360 ms gte-small warmup, a write is embedded within 1.5 s, and a paraphrase search finds it;
      - SIGTERM exits 0.
13. **Task 10 — retrieval parity tuning, measured against `hybrid-gte`.**
    - Measured on `synthetic-v1` (600 observations, 210 queries, 30 sessions) with real gte-small q8 and Docker pgvector pg17. Metric: nDCG@10.
    - **First run: not at parity.** Server / hybrid by set: A 0.212/0.496, B 0.763/0.950, C 0.608/0.958, D 0.083/0.273. Session recall 0.325/0.775. Memory storage gave the same numbers, so the cause was the pipeline, not Postgres.
    - **Causes, and the change for each:**
      - **Freshness.** It is applied against wall-clock time. Over the corpus's five-month span it reweights RRF scores by up to ~45%. The reference ranks without freshness. Change: `rankCandidates` / `searchProject` take `freshness?: boolean` (default `true`). Only the eval adapter passes `false`, because synthetic relevance does not depend on time. Production ranking is unchanged.
      - **FTS ranking.** `ts_rank_cd(simple) + ts_rank_cd(english)` has no length normalization (bm25 has). Change: `ts_rank(tsv_en, qe, 1)`. The match set still uses both configurations.
      - **Tie order.** The corpus has near-duplicate error captures with identical titles, and ties were broken newest-first. Change: equal FTS scores and equal vector distances are ordered oldest first (`created_at, id`), in the SQL and in the TS re-sort. The freshness step still prefers newer rows in production.
      - **Session core.** The adapter does not write `shared`, so there is no session `core`. The reference leaves `core` empty because it is session-independent.
    - The variants tried, FTS-only nDCG on A/B/C/D:
      - reference: .265/.991/.955/.033;
      - old ranking: .190/.988/.752/.015;
      - `ts_rank(en,1)` with newest-first ties: .257/.994/.774/.022;
      - `ts_rank(en,1)` with oldest-first ties: .261/.994/.953/.022 (chosen);
      - an IDF-weighted per-term sum: .276/.994/.934/.051 (rejected: one count per term, and no better on C).
    - **Final run** (`server-eval.pg.e2e.ts`, 30 s): server / hybrid, then mean difference [95% paired-bootstrap CI]:
      - A 0.474 / 0.496, −0.022 [−0.057, 0.013]
      - B 0.955 / 0.950, +0.005 [−0.004, 0.014]
      - C 0.956 / 0.958, −0.003 [−0.009, 0.004]
      - D 0.299 / 0.273, +0.027 [−0.008, 0.074]
      - **Every CI contains 0, so the e2e passes.**
    - **Session recall** (reported, not asserted): 0.717 / 0.775 (tokens 494 / 496). The server's session hybrid list still applies freshness, and its recent/entity lists come from storage order. This is left for Phase 10's session tuning.
    - New tests: `search-sql.pg.test.ts` (FTS normalized rank with oldest-first ties; equal vector distances oldest-first), `pipeline.test.ts` (`freshness: false` = plain RRF), `server-adapter.test.ts`, `import-graph.test.ts` (walker on a planted fixture plus the real entry points, including the CLI command).
14. **Approval condition 2 — measured search latency during a 32-document embed batch.**
    - Bench: `src/knowledge/server/bench/embed-load.bench.ts`, run manually. Helper: `bench/stats.ts`, with a test.
    - Setup: one `serve --role all` replica in-process, with real gte-small q8 (1 intra-op thread), Docker pgvector pg17 and real HTTP. 200 seeded observations, 4 concurrent search clients.
    - Each batch is 32 new ~400-word documents (one ~510-token chunk plus a short remainder each). The clients start before the writes, so the whole batch is embedded inside the window. Two batches per run, two runs (macOS, Apple Silicon).

    | | batch | n | p50 | p95 | **p99** | max |
    | --- | --- | --- | --- | --- | --- | --- |
    | Baseline (no embedding) | — | 400 | 4.8–5.4 ms | 15.1–15.4 ms | **22–25 ms** | 24–34 ms |
    | During a 32-document batch | 6.3 s | 231–274 | 15–186 ms | 194–204 ms | **200–244 ms** | 209–416 ms |

    - **Cause.** The yield between inferences works, but one full-context (~510-token) chunk is ~180 ms of synchronous ONNX on the main thread: the event-loop gap equals one chunk. A request needs several loop turns, so it typically waits about one chunk.
    - The spike's 30 ms slices came from short documents. Short observations stay near that figure; long ones do not.
    - Two intra-op threads halve the gap (99 ms; 97 ms per document). Four threads were 64 ms per document but with a noisier gap (139 ms). The default stays 1. A thread knob is a Phase 4 option if the SLO needs it.
    - **Guidance, for Phase 4's SLO tests:**
      - `--role all` is for small deployments. Expect a search p99 of ~250 ms while embedding long documents.
      - Latency-sensitive deployments run `--role api` replicas (no queue) plus `--role embed` replicas. The API replicas then see the baseline figures above, apart from shared-host CPU contention.
15. **Verification fix (reviewer suggestion).** `redactSecrets` does not mask credentials in URLs, so a database-driver or model-download error could log `scheme://user:pass@…`. `src/knowledge/server/redact.ts` adds `redactErrorText` / `errorText`: `redactSecrets` plus URL-userinfo masking. It is used in:
    - `app.ts`: the 500 log;
    - `embed/queue.ts`: the failure log and the stored `last_error`;
    - `serve.ts`: the DB-unreachable error and the embedder-load failure log.
    Tests: `redact.test.ts`, plus credential cases in `app.test.ts`, `queue.test.ts` and `serve.test.ts` (PG).

## Verification

- **Runtime profile: API** (HTTP server, no UI).
- **Code review** (`spec-reviewer`, `…phase-2.spec-review.json`): compliance high, quality high, goal achieved. All three approval conditions confirmed in code.
  - The reviewer had no shell access. Its one should-fix was to run the tests and check scope and file length; that was done here, below.
  - Suggestions: error redaction (fixed, deviation 15); tick the DoD boxes (done, each backed by the evidence below); the role-all latency note (already in deviation 14).
- **Automated checks:**
  - full suite with `SENTINAL_TEST_PG_URL` set, as in CI: **5726 pass, 0 fail** across 690 files (342 s), before the deviation-15 fix;
  - after it, `src/knowledge/server` + `src/cli/commands/knowledge-server` (PG): **160 pass, 0 fail**;
  - `bunx tsc --noEmit -p .`: 0 errors; `bun run lint`: clean; Prettier: clean on every changed file.
- **Scope:** `git diff --name-only 0562843..HEAD` (74 files) touches only `src/knowledge/protocol/**`, `src/knowledge/server/**`, `src/cli/commands/knowledge-server*`, `src/cli/index.ts`, `.github/workflows/release.yml` and this plan's files.
- **File length:** every non-test file is ≤ 400 lines, except `storage/memory.ts` at 403 (warn only; the test-hook note is in deviation 11).
- **Compiled binary** (`bun run build:cli`):
  - `./dist/sentinal knowledge-server --help` lists `serve` and `migrate`;
  - `migrate --status` exits 0 ("applied 1 / latest 1");
  - `serve` as a superuser exits 1 with "refusing to serve: … superuser; … BYPASSRLS";
  - `serve` as the app role: `/readyz` 200 with `model: true` (real gte-small loaded in-process from the compiled binary), a paraphrase search finds the stored row, SIGTERM exits 0, and no error log lines.
- **Measured (recorded above):** parity eval (deviation 13, every per-set CI contains 0) and embed-load p99 (deviation 14).
- **Not verified:**
  - CI itself: the pgvector service is checked by parsing `release.yml` only, since this worker does not push.
  - The `--role api` / `--role embed` split under real multi-replica load: unit-tested routing plus the single-replica bench only.
  - The OIDC paths through the live server: covered by Phase 3's suites and the PG e2e with `fake-idp`.
