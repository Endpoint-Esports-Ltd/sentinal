# Knowledge Protocol + Server Core

Created: 2026-12-18
Status: PENDING
Approved: No
Iterations: 0
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 2

> Awaiting detailed planning. Run `/spec <this-file>` to plan this phase.

## Summary

**Goal:** Build the `/v1` protocol and the server core: Postgres + pgvector storage for observations, server-side embeddings, and the search/timeline/context/stats endpoints. It uses Phase 3's real `authenticate`/`authorize`.
**Context:** See master plan at `docs/plans/2026-12-18-distributed-knowledge-server.md` (Decisions D1–D11, cross-phase contracts).
**Dependencies:** Phases 3 (auth) and 9 (retrieval core). Both land in Wave 1.

## Scope (from master plan)

- **Task 1 — spike first.** Run against `pgvector/pgvector`. Prove through `Bun.SQL`:
  - inserting and querying vectors with `::vector` casts and an HNSW cosine search;
  - an advisory lock;
  - `FOR UPDATE SKIP LOCKED`;
  - row-level security with `SET LOCAL`;
  - behaviour behind PgBouncer in transaction mode (prepared statements).

  Record the verdict in the plan. If `Bun.SQL` fails, stop and ask before switching drivers.
- **Tenant isolation:** the storage API takes a scope `(tenantId, namespace)` on every method, with no unscoped methods. Back it with Postgres RLS. Add negative tests for cross-tenant and cross-namespace access.
- **Imports:** the server uses `src/retrieval/` (Phase 9) for everything shared with the sidecar: composed text, embedder, RRF, freshness, entities, session-context building and rendering. It does **not** edit `src/memory/**`, which Phase 10 owns in Wave 2. Add an import-graph test that fails if `bun:sqlite` is reachable from `src/knowledge/server`.
- **Schema** follows "Retrieval & performance design":
  - `observation_vectors (observation_id, model_id, dim, dtype, chunk, embedding halfvec(384))`.
  - A generated identifier-aware `tsvector` with GIN, plus a `simple`-config copy.
  - `observation_entities`.
  - On observations: validity, citation and usage columns, plus `generation` on the project row and `row_count` for routing.
  - A covering index for recent N and per-table autovacuum settings.
  - D11 columns on observations:
    - `author` (the principal's subject, set by the server, never taken from the client);
    - `visibility` (`team` | `private`, required on write);
    - an `(project, author)` index.
  - An RLS policy plus storage filtering: `visibility = 'team' OR author = current_setting('sentinal.subject', true)`.
  - Negative tests: a private observation is invisible to another principal in search, get, timeline, context and stats counts, and to an admin.
- **Search:**
  - One SQL statement: a CTE with a vector top-50 and an FTS top-50, fused with RRF, then boosts and `applyFreshness`.
  - The vector half is size-routed: an exact scan on the `(tenant, project)` B-tree for small projects, HNSW with `iterative_scan = relaxed_order` above about 30k rows.
  - Responses carry trimmed index fields; full text comes from `GET /v1/projects/{id}/observations?ids=`.
- **Endpoints:**
  - `/v1/projects/{id}/session-context`, which runs every session-start search server-side, uses `buildSessionContext` and sends a generation ETag with 304 support. The ETag also hashes the request inputs and the UTC day, and usage counters never bump the generation. Add a test that a different query never gets a 304.
  - `/v1/search/batch` (≤8 queries).
  - gzip on responses above 1 KB.
- **Embedder loading:** use Phase 9's v3 loading recipe: the self-contained bundle with the `sharp` stub, provisioned in `deps/hf3`. **First verify** that the embedder Worker loads inside the compiled `sentinal` binary on macOS arm64 and Linux x64. If it does not, run the embedder in-process on the main thread, with the query LRU, and record the latency impact.
- **Embedder:** in a Worker, warmed up before `/readyz`, with the query-embedding LRU. The embed queue uses `SKIP LOCKED` batches of 32, woken by `LISTEN/NOTIFY` with polling as the fallback. Writes return 201 immediately and full text finds new rows at once.
- **Eval:** implement the Phase 9 harness adapter for the server pipeline (opt-in, needs `SENTINAL_TEST_PG_URL`). It must match the local pipeline's scores within the CI.
- **CLI:** `sentinal knowledge-server serve|migrate` in `src/cli/commands/knowledge-server.ts`, registered in `src/cli/index.ts` (this phase owns that file in Wave 2; Phase 10 adds no top-level command, because memory subcommands dispatch inside `src/memory/cli.ts`). Expose a subcommand registration point so Phase 4 can add `tokens`, `namespaces` and `aliases` without editing `index.ts`.
- **Files (owned):** `src/knowledge/protocol/**`, `src/knowledge/server/**`, `src/cli/commands/knowledge-server*.ts`, `src/cli/index.ts`, `.github/workflows/release.yml`. Not `src/memory/**`, and not `src/retrieval/**` (request changes from Phase 9's owner after Wave 1 instead).
- `src/knowledge/protocol/`: zod schemas and inferred types for every `/v1` request and response (observations, search, timeline, get, update, delete, context, stats, meta). Includes the projectId and namespace regexes and the UUIDv7 `uid`. Routes follow `/v1/projects/{projectId}/…`; the server resolves the namespace from the assignment (D9).
- Namespace basics (D9, D10):
  - Add a `project_assignments (tenant, project_id) → namespace` table, which is the sole authority, and seed a `default` namespace. Data rows are keyed by `(tenant, project_id)` only.
  - `POST /v1/locate {projectIds}` returns the namespace for ids the caller can read and an identical `unknown` for both unknown and forbidden ids.
  - `PUT /v1/projects/{id}/assignment` assigns a project that has no namespace yet.
  - Assign-on-first-write: honour the optional `namespace` hint when the caller can write there. Otherwise follow the D9 order (Phase 4 adds rules; until then, assign when the caller can write to exactly one namespace). Otherwise return 409 `PROJECT_UNASSIGNED`, listing only namespaces the caller can write to.
  - **No existence leaks:** a project assigned to a namespace the caller can't read returns 404 `PROJECT_NOT_FOUND`, the same as an unknown id, on both reads and writes.
  - `locate` accepts at most 100 ids per call and is rate-limited per principal.
  - Negative tests cover all three behaviours.
  - **RLS** follows the master plan's tenant-isolation contract: FORCE RLS, a non-owner app role, deny when the tenant is unset, and `sql.begin` + `SET LOCAL` on every call. The spike must also prove that an unset tenant returns 0 rows.
  - Rules-based auto-assignment and moves come in Phase 4.
- `src/knowledge/server/storage/`:
  - A `KnowledgeStorage` interface, an in-memory fake for unit tests, and a Postgres implementation using `Bun.SQL`.
  - Migration tables: tenants, namespaces (with `default` seeded), projects (`tenant, namespace, project_id, display_name`), observations (tsvector, JSON metadata, `uid` unique per tenant), observation_vectors (`vector(384)`, HNSW), embed_jobs, schema_migrations.
  - Migrations run under a pg advisory lock.
- Server app (`Bun.serve`):
  - Endpoints: `/healthz`, `/readyz`, `/v1/meta`, and observation routes that mirror today's sidecar memory semantics (dedupe via `dedupe-signature.ts`, sanitize, the same restore/context formatting).
  - Every `/v1` route goes through Phase 3's `authenticate`/`authorize`. The default `AUTH=none` (loopback only) yields the local principal (`namespaces: "*"`). Unit tests may inject a fake principal.
  - Every storage call takes `(tenantId, namespace)`.
- Embed worker: claims jobs with `FOR UPDATE SKIP LOCKED` and embeds with the shared `EmbeddingService`. Search falls back to FTS for rows still pending. Match local hybrid ranking where feasible.
- Before reusing any memory module that pulls in `bun:sqlite`, split it so the server does not import `bun:sqlite`.
- Postgres integration tests are opt-in via `SENTINAL_TEST_PG_URL`. Add a `pgvector/pgvector` service container to `.github/workflows/release.yml`.

- **Test support (from Phase 3):** `src/knowledge/auth/fake-idp.ts` is a reusable fake OIDC IdP (discovery, JWKS, introspection) for auth integration tests.
