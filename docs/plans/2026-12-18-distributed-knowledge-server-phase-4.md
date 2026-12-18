# Server: Specs, Notifications, Shared Memory + HA Implementation Plan

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 3

## Summary

**Goal:** Complete the knowledge server: namespace administration (rules, moves, aliases, audit), spec index/history, notifications, shared memory and the D11 team features, admin maintenance (decay/prune/stats, private purge, related search), production retrieval ranking (server freshness profile + per-query fusion weights, at ≥ local-sidecar quality), a result cache, observability (`/metrics`, per-stage histograms, recall canary, structured redacted logs), HA hardening (drain, claim release, rate limits, commit LSN), the operator CLI (`tokens`, `namespaces`, `projects`, `aliases`), a Zitadel PAT introspection check, and a k6 suite with an SLO gate on split `--role api` / `--role embed` replicas.

**Architecture:** Phase 2's `KnowledgeStorage` stays the observation contract. Phase 4 adds sibling storage contracts — `AdminStorage` (namespaces, rules, assignments, aliases, audit), `SpecStorage`, `NotificationStorage`, `MaintenanceStorage` — composed into `ServerStorage`, each with an in-memory fake and a Postgres implementation that pass one contract suite. Postgres gets migration V2 (new RLS tables + an `authors` column + a grep-guarded `purge` policy exception, like Phase 2's `embed` one). Routes stay in `src/knowledge/server/routes/`, authenticate with Phase 3, resolve the namespace through `project-access.ts` (now alias-aware and rule-aware, D9 order) and authorize with `authorize()`. Ranking keeps one SQL round trip and moves to weighted RRF (`fusionWeights`) plus a tie-breaker freshness profile; a per-replica LRU result cache is keyed by generation and subject. A tiny in-house Prometheus registry backs `/metrics`.

**Tech Stack:** Bun 1.3.10 (`Bun.SQL`, `Bun.serve`), PostgreSQL 17 + pgvector, zod 4, commander, `@huggingface/transformers` 3.8.1 (Phase 9 loader), k6 (run through the `grafana/k6` Docker image), Zitadel (Docker, opt-in check).

## Approval Conditions (coordinator, 2026-12-18)

Approved with conditions (binding):

1. Use-time auto-promotion: off by default, per-namespace threshold on the author's **own** `use_count` only; an `audit_log` entry per promotion; idempotent.
2. `server-<resource>.ts` protocol files; never touch `protocol/index.ts` — exports needed by the client are reported to the coordinator, who wires the barrel at merge.
3. Recall canary (**changed**): keep the admin trigger, AND expose `/metrics` gauges (recall@10, last-run timestamp, pass/fail flag), AND a one-shot CLI `knowledge-server canary` (exit 1 below threshold) for a Phase 7 CronJob; optional in-process interval, default off.
4. HA.md documents measured p99 for a combined replica and for split api/embed replicas, and recommends the split as the default topology.
5. `tokens create` writes the tokens file only (hash, atomic, 0600, hot reload) — no DB-backed tokens. Every admin mutation writes `audit_log` with the actor.
6. `/metrics` labels never carry project ids, subjects, tokens or query text; tenant/namespace labels only if bounded.
7. Isolation suite covers wrong-tenant, wrong-namespace, unassigned project (404 parity), private-from-another-author (team member AND admin), purge limited to private rows, and the result cache never serving across subjects or generations.
8. Eval report: per-category nDCG server vs local-sidecar on both corpora (synthetic + private; private metrics only, never committed).
9. Long k6/eval jobs run detached to the OpenCode temp dir; containers I start are stopped by name.

## Scope

### In Scope

Everything in the stub's Scope and Carry-over sections (binding), organised into the tasks below. Notably:

- D9 auto-assignment rules (explicit ids + origin patterns with the `sha256("v1\n"+displayName) == projectId` check), the 4-step order, 409 listing only writable namespaces, squatting / forged-`displayName` negative tests; namespace create/list/delete (refused when projects are assigned); assignment list + move (admin, one-row update); audit log of every assignment/namespace/alias/purge change.
- Project aliases (old id → canonical id) resolved on every project route and in locate.
- Specs (idempotent snapshot upsert, append-only events by uid, list/history/metrics) and notifications (project-scoped or namespace-global, unread per principal, mark read).
- Shared flag promote/demote, private → team promotion (author endpoint + per-namespace auto-promotion threshold, off by default), `author` filter on timeline (search already has it), team dedupe with extra `authors`, private never merging into another author's row.
- Admin: decay/prune/stats, compliance purge of private rows (delete-only, audit-logged), related-projects search fan-out filtered by grants.
- Ranking: `SERVER_FRESHNESS` tie-breaker profile + `fusionWeights` adoption; server eval re-run against Postgres, gated against **local-sidecar** (and `hybrid-gte`) per category.
- Result cache; `/metrics` with per-stage histograms, cache hits, embedding lag, plan choice, tokens-file state; `/readyz` tokens-file detail; recall canary.
- HA: graceful drain + embed-claim release, request body limit at the listener, per-principal rate limiting (per replica, documented), structured JSON logs with redaction, commit LSN on writes + `x-sentinal-min-lsn` read gate, `EMBED_THREADS` knob, role-split documentation (`src/knowledge/server/HA.md`).
- CLI: `knowledge-server tokens create|list`, `namespaces create|list|delete|set-rules`, `projects assign|move|list`, `aliases add|list` (direct DB, as the app role through the storage API).
- Zitadel PAT introspection check against a containerized Zitadel (opt-in test + bootstrap script); `resolveGrants` fallback (`OIDC_SUBJECT_GRANTS_FILE`) wired in server config if the real claims lack tenant/roles.
- k6 suite (`tests/load/`) at 1k/10k/100k rows, seeding, cold/warm cache, report vs the master SLO table; SLO gate measured on split replicas; tuning results recorded in this plan.

### Out of Scope

- Read replicas themselves (only the LSN contract + gate are built), materialized core context, micro-batching, a shared embedding cache (master: "only when a metric demands").
- Cross-replica rate limiting (per replica, documented).
- Client changes (Phases 5/6), deployment artifacts (Phase 7), `docs/knowledge-server-operations.md` (Phase 7 — the role split is documented in `src/knowledge/server/HA.md`, which Phase 7 can link/copy).
- Editing existing protocol files, `src/retrieval/**`, `src/memory/**`, `src/sidecar/**`, `src/cli/index.ts`, `src/knowledge/auth/**`.

## Context for Implementer

- **Patterns to follow:**
  - Storage contract + fake + PG: `src/knowledge/server/storage/types.ts`, `storage/memory.ts`, `storage/pg/*.ts`, contract suite `storage/contract.ts` (`runStorageContract`, run by `storage/memory.test.ts` and `storage/pg/storage.pg.test.ts`).
  - Tenant scoping: every PG call through `withScope` (`storage/pg/tx.ts:34`); privileged exceptions only through grep-guarded helpers (`withEmbedScope`, `storage/pg/guards.test.ts`).
  - Routes: `Route` objects (`app.ts:63`), project resolution `project-access.ts:resolveProject`, body parsing `http.ts:parseBody`, errors `errorResponse`.
  - App tests: `testing/app-fixture.ts` (in-memory storage + fake auth); PG HTTP tests: `http.pg.test.ts`.
  - CLI: `src/cli/commands/knowledge-server-subcommands.ts` (append to `KNOWLEDGE_SERVER_SUBCOMMANDS`; lazy imports).
- **Conventions:** 400-line warn / 600 block (tests exempt) — `storage/memory.ts` is already 403, so new fake domains go in new files; TDD guard on every `src/**/*.ts`; `bunx prettier --write` touched files; tests import `bun:test`; PG tests are `*.pg.test.ts`, opt-in through `SENTINAL_TEST_PG_URL` (`testing/pg-harness.ts`); never log tokens (`redact.ts` `errorText`).
- **Key files:** `storage/pg/schema.ts` (V1 + RLS policies), `search/pipeline.ts` (ranking), `session-context.ts` (ETag), `serve.ts` (process wiring/stop), `config.ts` (env), `routes/meta.ts` (locate/assignment, capabilities), `eval/server-adapter.ts` + `eval/server-eval.pg.e2e.ts`.
- **Gotchas:**
  - Bun.SQL returns bigint as string, timestamptz as Date; bind arrays only via `pgArray`.
  - `SET LOCAL` only inside `sql.begin`.
  - RLS: for DELETE/UPDATE with a WHERE, the SELECT policy also applies — the purge path therefore needs a `purge` role exception on SELECT **and** DELETE, and the purge module must never select content (grep-guarded).
  - Superusers bypass RLS: tests use the harness's owner/app roles.
  - `ErrorCode` (protocol/meta.ts) is closed; new codes live in a new `server-errors.ts` and the server's `errorResponse` accepts the wider union.
  - Freshness: core `FRESHNESS_DEFAULTS` reorder RRF ranks (local nDCG .81 → .53). Use a tie-breaker profile (`LOCAL_FRESHNESS` values) — never the defaults.
  - `rrf` lists must be passed in the fixed `[vector, keyword, entity]` order with `fusionWeights(query)` (`src/retrieval/fusion.ts`).
- **Domain context:** D9 (namespaces = explicit assignments, rules only for unassigned projects), D11 (author, visibility, admins delete-but-never-read private), master "Retrieval & performance design" + SLO table.

## Runtime Environment

- PG for tests: `docker run -d --name sentinal-p4-pg -p 127.0.0.1:55441:5432 -e POSTGRES_PASSWORD=p4test pgvector/pgvector:pg17` → `SENTINAL_TEST_PG_URL=postgres://postgres:p4test@127.0.0.1:55441/postgres`.
- Server: `bun src/cli/index.ts knowledge-server migrate` (owner URL) then `serve --role api|embed|all` (app URL), health `GET /healthz`, ready `GET /readyz`, metrics `GET /metrics`.
- k6: `docker run --rm -i grafana/k6 run - < tests/load/search.js` with `BASE_URL=http://host.docker.internal:<port>`.

## Assumptions

- `pg_current_wal_lsn()` is executable by the non-owner app role (PUBLIC by default) — Task 9 tests it; fallback: omit `lsn` and document. Tasks 9.
- Bun `server.stop()` (no force) stops accepting and resolves after in-flight requests finish — verify with Context7/test in Task 9; fallback: in-app in-flight counter + wait.
- A containerized Zitadel can be bootstrapped non-interactively with a machine user + PAT (`ZITADEL_FIRSTINSTANCE_*`) — Task 14 checks with Context7; fallback: document, keep fail-closed, ship the `resolveGrants` fallback behind config, test it with `fake-idp.ts`.
- Synthetic vectors are adequate for latency load tests at 10k/100k rows (search latency depends on row count and plan, not semantics); recall canary uses real embeddings on the eval corpus. Task 15.
- Adopting `fusionWeights` + a tie-breaker freshness keeps the server ≥ local-sidecar per category (Phase 10 measured the same change locally). Task 8 — if not, tune and record.

## Testing Strategy

- Unit: in-memory storage + app fixture for every route (auth, 404 parity, 403 scope, validation); pure modules (rules matcher, freshness/fusion ranking, cache key, metrics registry, rate limiter, logger redaction, LSN compare).
- Contract: `runAdminContract`, `runSpecContract`, `runNotificationContract`, `runMaintenanceContract` over memory (always) and PG (opt-in).
- PG integration: RLS negative tests (cross-tenant, cross-namespace, purge never reads, unset tenant), migration V2, HNSW canary, LSN.
- Security suite: `isolation.test.ts` (memory) + `isolation.pg.test.ts` — every new route × {other tenant, other namespace, project-narrowed token, missing scope}.
- E2E (opt-in): server eval parity vs local-sidecar and hybrid-gte on Postgres; Zitadel introspection; k6 SLO gate.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Purge exception leaks private content | Low | High | Policy exception keyed on `sentinal.role='purge'`, set only by `withPurgeScope` (grep-guard), purge SQL is `DELETE … RETURNING id` only; PG test proves admin search/get still see 0 private rows |
| Rule matching enables squatting | Medium | High | D9 order with block step; negative tests for squatting, forged `displayName`, multi-match 409 |
| Result cache serves another subject's private rows | Low | High | Key includes tenant, subject, project, generation, filters; test with two subjects |
| Freshness/fusion change drops eval quality | Medium | Medium | Tie-breaker profile; gated parity e2e vs local-sidecar; tune and record |
| SLO gate noisy on a laptop | High | Medium | Measure on split replicas, record runs, gate p95/p99 with documented headroom; k6 thresholds from the SLO table |
| Zitadel bootstrap too costly | Medium | Low | Timebox; fallback documented + fail-closed + `resolveGrants` fallback |
| File-length breaches (memory fake, pg modules) | High | Low | New domains in new files from the start |

## Pre-Mortem

1. **Alias resolution added only to `resolveProject` but not to locate/assignment/related search** (Task 5) → Trigger: an isolation test calling `/v1/locate` with an alias id returns `unknown`.
2. **Rule evaluation reads namespaces the caller cannot see and its 409/404 leaks their names** (Task 5) → Trigger: negative test asserting the 409 body lists only writable namespaces fails.
3. **Ranking change helps synthetic but session-context recall drops** (Task 8) → Trigger: parity e2e `sessions` recall below Phase 2's 0.717.
4. **`--role api` replica still loads the model / pays embed cost** (Task 15) → Trigger: api replica RSS or `/metrics` embed histogram shows document embeds.

## Execution Waves

Single worker, so waves are sequential groups (no parallel execution); within a wave tasks touch disjoint files.

**Wave 1** — foundations: Task 1 (protocol), Task 2 (migration V2 + storage contracts types).
**Wave 2** — storage domains: Task 3 (admin storage), Task 4 (spec + notification storage).
**Wave 3** — routes: Task 5 (namespace admin, rules, aliases, access), Task 6 (spec + notification routes).
**Wave 4** — observations: Task 7 (shared, promotion, team dedupe, author filter, purge, maintenance, related search).
**Wave 5** — retrieval + cache: Task 8 (freshness profile, fusion weights, result cache, eval rerun).
**Wave 6** — ops: Task 9 (HA: drain, claim release, limits, LSN, logs), Task 10 (metrics + histograms + readiness detail), Task 11 (recall canary + plan metric).
**Wave 7** — CLI + auth: Task 12 (CLI), Task 13 (security isolation suite), Task 14 (Zitadel).
**Wave 8** — load: Task 15 (k6 + SLO gate + tuning + HA.md).

## Goal Verification

### Truths

1. `src/knowledge/server/storage/pg/schema.ts` `MIGRATIONS` contains version 2, and `migrate.pg.test.ts` applies it (applied 2 / latest 2).
2. `PUT /v1/admin/namespaces/{ns}` with an admin token returns 201, `DELETE` of a namespace with an assigned project returns 409 `NAMESPACE_NOT_EMPTY`.
3. A first write of an unassigned project whose rule names a namespace the writer cannot write returns 404 (squat blocked), and a forged `displayName` matching an origin rule does not assign (tests in `project-access.test.ts`).
4. `grep -n "fusionWeights" src/knowledge/server/search/pipeline.ts` and `grep -n "SERVER_FRESHNESS" src/knowledge/server/search/*.ts` match; the parity e2e prints server ≥ local-sidecar per set (CI hi ≥ 0).
5. `GET /metrics` returns `sentinal_search_stage_seconds_bucket`, `sentinal_result_cache_total`, `sentinal_tokens_file_ok` and `sentinal_embedding_lag_seconds`.
6. `POST /v1/projects/{id}/observations` returns `lsn` (and `x-sentinal-lsn`) on Postgres.
7. `sentinal knowledge-server --help` lists `tokens`, `namespaces`, `projects`, `aliases`.
8. `tests/load/` contains the k6 scripts and the plan records measured p50/p95/p99 per SLO row on split replicas.

### Artifacts

| Artifact | Provides | Exports |
| --- | --- | --- |
| `src/knowledge/protocol/server-admin.ts` | admin/namespace/alias/purge/maintain/related schemas | `NamespaceRulesSchema`, `AliasRequestSchema`, … |
| `src/knowledge/protocol/server-specs.ts` | spec snapshot/events/metrics schemas | `SpecSnapshotSchema`, `SpecEventsRequestSchema` |
| `src/knowledge/protocol/server-notifications.ts` | notification schemas | `NotificationCreateSchema` |
| `src/knowledge/protocol/server-errors.ts` | extra error codes | `SERVER_ERROR_CODES` |
| `src/knowledge/server/storage/pg/schema-v2.ts` | migration V2 | `V2` |
| `src/knowledge/server/storage/admin-types.ts` | new storage contracts | `AdminStorage`, `SpecStorage`, `NotificationStorage`, `MaintenanceStorage`, `ServerStorage` |
| `src/knowledge/server/assignment-rules.ts` | D9 rule matching | `evaluateRules`, `originMatches` |
| `src/knowledge/server/routes/admin-*.ts`, `routes/specs.ts`, `routes/notifications.ts`, `routes/team.ts` | HTTP routes | route arrays |
| `src/knowledge/server/search/ranking.ts` | freshness profile + weighted fusion | `SERVER_FRESHNESS`, `rankCandidates` |
| `src/knowledge/server/cache.ts` | result cache | `createResultCache`, `resultCacheKey` |
| `src/knowledge/server/metrics.ts` | Prometheus registry | `createMetrics` |
| `src/knowledge/server/canary.ts` | recall canary | `runRecallCanary` |
| `src/cli/commands/knowledge-server-admin.ts` | operator CLI | subcommands |
| `tests/load/*.js`, `tests/load/seed.ts` | k6 suite | — |
| `src/knowledge/server/HA.md` | role split / HA notes | — |

### Key Links

| From | To | Via | Pattern |
| --- | --- | --- | --- |
| `app.ts` | admin/spec/notification routes | route list | `adminRoutes\|specRoutes\|notificationRoutes` |
| `project-access.ts` | `assignment-rules.ts` | first-write assignment | `evaluateRules` |
| `project-access.ts` | aliases | canonical id | `resolveAlias` |
| `search/pipeline.ts` | `src/retrieval/fusion.ts` | weighted RRF | `fusionWeights` |
| `serve.ts` | `metrics.ts` | `/metrics` + tokens state | `tokensFileState` |
| `knowledge-server-subcommands.ts` | `knowledge-server-admin.ts` | subcommand list | `ADMIN_SUBCOMMANDS` |

## Progress Tracking

- [x] Task 1: Protocol schemas (Wave 1)
- [x] Task 2: Migration V2 + storage contract types (Wave 1)
- [x] Task 3: Admin storage (namespaces, rules, assignments, aliases, audit) (Wave 2)
- [x] Task 4: Spec + notification storage (Wave 2)
- [x] Task 5: Namespace admin routes, D9 rules, moves, aliases in access (Wave 3)
- [x] Task 6: Spec + notification routes (Wave 3)
- [x] Task 7: Team features, shared, purge, maintenance, related search (Wave 4)
- [x] Task 8: Ranking (freshness profile + fusion weights), result cache, eval rerun (Wave 5)
- [x] Task 9: HA: drain, claim release, limits, rate limiting, logs, commit LSN (Wave 6)
- [x] Task 10: Metrics, per-stage histograms, readiness detail (Wave 6)
- [x] Task 11: Recall canary + plan-choice metric (Wave 6)
- [x] Task 12: Operator CLI (tokens, namespaces, projects, aliases) (Wave 7)
- [x] Task 13: Isolation/security suite (Wave 7)
- [x] Task 14: Zitadel PAT introspection check + resolveGrants fallback (Wave 7)
- [x] Task 15: k6 suite, SLO gate on split roles, tuning, HA.md (Wave 8)

**Total Tasks:** 15 | **Completed:** 15 | **Remaining:** 0

## Implementation Tasks

### Task 1: Protocol schemas

**Objective:** New `/v1` schemas for admin, specs, notifications, team operations and extra error codes, in new files only.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/protocol/server-admin.ts` (namespace create/list, rules `{projectIds?: pid[], origins?: glob[], autoPromoteThreshold?: int|null}`, assignment move `{namespace}`, alias `{aliasId, canonicalId}`, purge `{projectId, author?, ids?, before?}`, maintain `{action: decay|prune|stats, threshold?, dryRun?}`, related search `{targets: [{namespace, projectId}] ≤ 20, query, limit}`, canary)
- Create: `src/knowledge/protocol/server-specs.ts` (snapshot `{title, status, type?, startedAt?, completedAt?, tasks: [{position, title, status, startedAt?, completedAt?}]}`, events `{events: [{uid, type, payload?, at}] ≤ 100}`, metrics response mirroring `SpecMetricsData`)
- Create: `src/knowledge/protocol/server-notifications.ts` (create `{uid, type: info|warning|error|success, title, message?, source?, specSlug?, scope: "project"|"namespace"}`, list query, mark-read `{ids}`)
- Create: `src/knowledge/protocol/server-team.ts` (share `{shared}`, promote, timeline author query, write response `lsn?`)
- Create: `src/knowledge/protocol/server-errors.ts` (`NAMESPACE_NOT_EMPTY`, `NAMESPACE_EXISTS`, `ALIAS_CONFLICT`, `NOT_CAUGHT_UP`, union with `ERROR_CODES`)
- Test: `src/knowledge/protocol/server-protocol.test.ts`

**Key Decisions / Notes:** `.strict()` objects like Phase 2; origin globs validated (`*` segments only, lowercase, no scheme); never edit `index.ts` — server and client import the files directly.

**Definition of Done:**

- [ ] Schemas reject unknown keys, oversize lists, bad ids/namespaces
- [ ] `bun test src/knowledge/protocol` passes

**Verify:** `bun test src/knowledge/protocol`

### Task 2: Migration V2 + storage contract types

**Objective:** Postgres schema for every Phase 4 table with FORCE RLS, plus the TypeScript storage contracts.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/server/storage/pg/schema-v2.ts` — every key is tenant-qualified (no cross-tenant/cross-project oracle):
  - `namespace_rules` PK `(tenant_id, namespace)` FK → namespaces ON DELETE CASCADE (project_ids text[], origins text[], auto_promote_threshold int NULL);
  - `project_aliases` PK `(tenant_id, alias_id)`, `canonical_id`, `created_by`, `created_at`;
  - `audit_log` (id bigserial, tenant_id, at, actor, action, target jsonb) — app role gets **INSERT + SELECT only** (append-only; UPDATE/DELETE refused);
  - `specs` PK `(tenant_id, project_id, slug)` (title, status, type, started_at, completed_at, tasks jsonb, updated_at) FK → projects ON DELETE CASCADE;
  - `spec_events` UNIQUE `(tenant_id, uid)`, index `(tenant_id, project_id, slug, at)`;
  - `notifications` (id bigserial, tenant_id, namespace, project_id NULL = namespace-global, uid, …) UNIQUE `(tenant_id, uid)`;
  - `notification_reads` PK `(tenant_id, notification_id, subject)`;
  - `observations.authors text[] NOT NULL DEFAULT '{}'`;
  - FORCE RLS + tenant policies on every new table; GRANTs to the app role on every new table and USAGE on new sequences (V1 pattern, `schema.ts:202-206`);
  - purge exception on **observations only**, SELECT and DELETE: `T AND current_setting('sentinal.role', true) = 'purge' AND visibility = 'private'` (vectors/entities go by the existing FK `ON DELETE CASCADE`, which Postgres runs without RLS — no exception on those tables).
- Modify: `src/knowledge/server/storage/pg/schema.ts` (append V2 to `MIGRATIONS`)
- Create: `src/knowledge/server/storage/server-types.ts` (`AdminStorage`, `SpecStorage`, `NotificationStorage`, `MaintenanceStorage`, `ServerStorage`)
- Test: `src/knowledge/server/storage/pg/migrate-v2.pg.test.ts`, `src/knowledge/server/storage/pg/guards.test.ts` (extend: `withPurgeScope` only in purge module)

**Definition of Done:**

- [ ] Migration applies on a V1 DB and fresh; `migrate --status` latest = 2
- [ ] Unset tenant reads 0 rows in every new table; cross-tenant insert fails
- [ ] The same uid / slug / alias id in two tenants (and two projects) succeeds independently
- [ ] The app role can CRUD every new table; UPDATE/DELETE on `audit_log` is refused
- [ ] Purge exception only active with `sentinal.role='purge'` and only for private rows; team rows are not deletable through it; cascaded vector/entity rows disappear

**Verify:** `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/storage/pg`

### Task 3: Admin storage

**Objective:** Namespaces (create/list/delete-if-empty), rules get/set, assignments list/move, aliases add/list/resolve, audit append/list — memory fake + PG, one contract suite.
**Dependencies:** Task 2
**Wave:** 2

**Files:**

- Create: `src/knowledge/server/storage/pg/admin.ts`, `src/knowledge/server/storage/memory-admin.ts`, `src/knowledge/server/storage/contract-admin.ts`
- Modify: `src/knowledge/server/storage/pg/storage.ts`, `src/knowledge/server/storage/memory.ts` (compose; move `addNamespace` hook to the real method), `src/knowledge/server/storage/memory.test.ts`, `src/knowledge/server/storage/pg/storage.pg.test.ts`

**Key Decisions / Notes:** move = one-row `UPDATE project_assignments` (+ audit, + generation bump) in one transaction; alias refused (`ALIAS_CONFLICT`) when the alias id has an assignment or a projects row, is itself canonical for another alias, equals the canonical, or when the canonical is itself an alias or unassigned — so resolution is exactly one hop; every mutation writes `audit_log` in the same transaction.

**Definition of Done:**

- [ ] Contract passes on memory and PG; audit row per mutation; delete of a non-empty namespace refused

**Verify:** `bun test src/knowledge/server/storage`

### Task 4: Spec + notification storage

**Objective:** Idempotent spec snapshot upsert (bump project generation only on change), events by uid (replay = no-op), list/get/history/metrics; notifications create (idempotent by uid), unread per subject + project (project rows ∪ namespace-global of the project's namespace), mark read.
**Dependencies:** Task 2
**Wave:** 2

**Files:**

- Create: `src/knowledge/server/storage/pg/specs.ts`, `src/knowledge/server/storage/pg/notifications.ts`, `src/knowledge/server/storage/memory-specs.ts`, `src/knowledge/server/storage/contract-specs.ts`
- Modify: storage composition files as in Task 3

**Definition of Done:**

- [ ] Same snapshot twice → one row, generation unchanged; replayed event uid → ignored
- [ ] Notification unread list differs per subject; mark-read only affects the caller

**Verify:** `bun test src/knowledge/server/storage`

### Task 5: Namespace admin routes, D9 rules, moves, aliases in access

**Objective:** Admin routes and the full D9 first-write order; alias resolution everywhere a project id enters.
**Dependencies:** Tasks 1, 3
**Wave:** 3

**Files:**

- Create: `src/knowledge/server/assignment-rules.ts` (+ test): `originMatches(glob, displayName)`, `evaluateRules(rules, projectId, displayName)` → matched namespaces, with the origin rule counting only if `sha256("v1\n"+displayName) === projectId.slice(5)` (exact D6 derivation; `pid1_` only)
- Create: `src/knowledge/server/routes/admin-namespaces.ts` (+ test): `GET/PUT/DELETE /v1/admin/namespaces[/{ns}]`, `PUT /v1/admin/namespaces/{ns}/rules`, `GET /v1/admin/namespaces/{ns}/projects`, `POST /v1/projects/{pid}/move`, `PUT/GET /v1/admin/aliases`, `GET /v1/admin/audit`
- Modify: `src/knowledge/server/project-access.ts` (+ test) — alias → canonical; first write: (1) exactly one namespace's rule matches → assign there if writable, (2) any matching rule pointing at an unwritable namespace blocks (404), (3) hint / sole writable namespace, (4) 409 listing writable only; multiple rule matches → 409 (writable only)
- Modify: `src/knowledge/server/routes/meta.ts` (locate + assignment through aliases; capabilities), `src/knowledge/server/app.ts` (route list, storage type)

**Key Decisions / Notes:** admin = `can(p, "admin", ns)` on the namespace concerned; namespace create/list need admin on that name (list returns only namespaces the caller can read); move needs admin on **both** source and target; ns names never echoed to callers who cannot read them. **Aliases** need admin on the canonical project's namespace; an alias id that any namespace's rule reserves (explicit id or verified origin) is refused unless the caller is also admin of that namespace (same 404/409 shape, no namespace named); alias resolution runs before rule evaluation and is one hop.

**Definition of Done:**

- [ ] Negative tests: squatting blocked, forged `displayName` ignored, multi-match 409 lists writable only, move without admin on source → 404
- [ ] Alias id reads/writes hit the canonical project; locate with alias answers the canonical's namespace
- [ ] Alias onto a rule-reserved id → refused without naming the namespace; alias chain refused; alias by a non-admin of the canonical's namespace → 404

**Verify:** `bun test src/knowledge/server`

### Task 6: Spec + notification routes

**Objective:** `/v1/projects/{pid}/specs[/{slug}[/events|/metrics]]`, `/v1/projects/{pid}/notifications`, `/v1/namespaces/{ns}/notifications` (namespace-global create: admin; list: read), `POST /v1/notifications/read`.
**Dependencies:** Tasks 1, 4, 5
**Wave:** 3

**Files:**

- Create: `src/knowledge/server/routes/specs.ts`, `src/knowledge/server/routes/notifications.ts` (+ tests)
- Modify: `src/knowledge/server/app.ts`

**Definition of Done:**

- [ ] read scope → GET only; write → PUT/POST; unknown/forbidden project → identical 404
- [ ] metrics shape equals sidecar `SpecMetricsData`
- [ ] mark-read only touches notifications in namespaces the caller can read, and answers identically (`{marked: n}` counting readable ids) whether a foreign id exists or not

**Verify:** `bun test src/knowledge/server/routes`

### Task 7: Team features, shared, purge, maintenance, related search

**Objective:** D11 team behaviour and admin maintenance.
**Dependencies:** Tasks 2, 3, 5
**Wave:** 4

**Files:**

- Create: `src/knowledge/server/routes/team.ts` (+ test): `POST …/observations/{id}/share {shared}` (write; author or any team member for team rows), `POST …/observations/{id}/promote` (author only, private → team), `GET …/timeline?author=`
- Create: `src/knowledge/server/routes/admin-maintenance.ts` (+ test): `POST /v1/projects/{pid}/admin/maintain` (decay/prune/stats; admin), `POST /v1/projects/{pid}/admin/purge-private` (admin; returns count; audit), `POST /v1/search/related`
- Create: `src/knowledge/server/storage/pg/maintenance.ts`, `src/knowledge/server/storage/pg/purge.ts` (`withPurgeScope`, delete-only), `src/knowledge/server/storage/memory-maintenance.ts`, `src/knowledge/server/storage/contract-team.ts`
- Modify: `storage/pg/observations.ts` + `storage/memory.ts` dedupe (team ↔ team only, append `authors`; private only into the same author's private row), `storage/pg/tx.ts` (`withPurgeScope`), `storage/pg/reads.ts` (timeline author)

**Key Decisions / Notes:**
- Decay mirrors local `decayQualityScores` (per-type rates per 30 days, floor 0.1, never raises) on rows the admin can see (team + own private); bumps generation. Prune deletes visible non-`shared` rows below the threshold; `dryRun` counts. Stats = quality histogram + counts. Private rows of others are never decayed or pruned — only purged.
- **Auto-promotion (deviation, see Deviations):** evaluated **when the author uses the row**, only in the author-scoped `getObservations(markUsed)` path (`withScope`, `author = scope.subject` in the UPDATE): if the namespace's `auto_promote_threshold` is set and `use_count ≥ threshold`, the row becomes `team` (vectors/entities visibility updated, audit-logged, generation bumped). No privileged background job is needed, because only the author can raise their private row's `use_count`. A grep guard keeps `markUsed` out of `embed/`, `purge.ts`, `canary.ts` and maintenance modules; a test shows the embed queue never promotes.
- Purge: `withPurgeScope` (grep-guarded to `purge.ts`), SQL is only `DELETE … WHERE visibility = 'private' AND … RETURNING id` (the guard also rejects any `SELECT` of title/content/metadata in `purge.ts`); bumps generation; audit-logged with count only.
- Related search: each target's assignment must equal the given namespace and pass `authorize(read)`; others are reported `{unknown: true}` (no leak); results merged round-robin like `src/memory/related-search.ts`.

**Definition of Done:**

- [ ] Teammate's identical team write → `deduped`, `authors` includes both; private write never merges into another author's row
- [ ] Admin purge deletes bob's private rows; admin search/get still returns 0 private rows (PG test)
- [ ] Related search with a forbidden target returns `unknown` for it, results for the rest

**Verify:** `bun test src/knowledge/server` (+ PG)

### Task 8: Ranking, result cache, eval rerun

**Objective:** Binding carry-overs: tie-breaker freshness + `fusionWeights`, result cache, eval parity on Postgres vs local-sidecar.
**Dependencies:** Task 7
**Wave:** 5

**Files:**

- Create: `src/knowledge/server/search/ranking.ts` (+ test): `SERVER_FRESHNESS` (= `LOCAL_FRESHNESS` values, copied — server must not import `src/memory/search`), `rankCandidates` with `rrf([vector, fts, entity], {weights: fusionWeights(query)})` where the entity list is entity-matched candidates in fused order (replacing the 1.25 multiplier only if the eval prefers it — measured, recorded)
- Create: `src/knowledge/server/cache.ts` (+ test): LRU (default 2,000 entries, 60 s TTL), key `(tenant, subject, project, generation, normalized query, mode, k, model, types, author, files, includeInvalid)`
- Modify: `src/knowledge/server/search/pipeline.ts` (+ test), `routes/context.ts` (cache use), `eval/server-adapter.ts` (production ranking; timestamps shifted so newest = 1 day old, like local-sidecar), `eval/server-eval.pg.e2e.ts` (compare vs local-sidecar AND hybrid-gte; assert CI hi ≥ 0 vs local-sidecar per set)

**Key Decisions / Notes:**
- Cache lookup happens only **after** `resolveProject` + `authorize` — a revoked/narrowed token or a moved project is refused even with a warm cache.
- Mutations that bump `projects.generation`: observation create/update/delete, dedupe update (occurrences/authors), share, promote (manual and auto), decay, prune, purge, move, alias add (on the canonical). Spec/notification writes do not affect search and do not bump it.
- **Parity gate (the eval harness's categories are the query sets A–D plus session recall):** per set, the server's point-estimate nDCG@10 must be ≥ local-sidecar's (paired-bootstrap CI reported alongside); session recall reported vs local-sidecar and Phase 2's 0.717. A set that misses by less than its CI half-width is escalated to the coordinator rather than silently accepted.

**Definition of Done:**

- [ ] Parity e2e on Postgres: server nDCG@10 ≥ local-sidecar per set A/B/C/D (point estimate), CIs and session recall recorded here
- [ ] Cache: a write bumps generation → miss; two subjects never share entries; after a promote another subject misses; after scope revocation the request is 404 with a warm cache

**Verify:** `SENTINAL_TEST_PG_URL=… SENTINAL_EVAL_SERVER=1 bun test ./src/knowledge/server/eval/server-eval.pg.e2e.ts`

**Measured (2026-12-18, Postgres 17 + pgvector, gte-small q8, paired bootstrap 95% CI of server − local-sidecar):**

| Set | Synthetic server | local-sidecar | CI | Private server | local-sidecar | CI |
| --- | --- | --- | --- | --- | --- | --- |
| A | .540 | .483 | [+.007, +.109] | .944 | .945 | [−.025, +.023] |
| B | .998 | .991 | [+.001, +.017] | .724 | .752 | [−.092, +.043] |
| C | .959 | .957 | [−.003, +.008] | .914 | .916 | [−.019, +.024] |
| D | .325 | .252 | [+.014, +.148] | .590 | .602 | [−.088, +.053] |
| Session recall | .758 | .758 | [0, 0] (Phase 2 .717) | .884 | .916 | [−.092, .000] |

- **Ranking change found by the eval (recorded deviation):** the first run (ts_rank keyword list) missed synthetic A (.448, CI hi −.003) and private B badly (.58 vs .75; keyword list alone .577 vs local FTS5 bm25 .746). `ts_rank` has no IDF, so rows matching several common words outranked the row holding a rare identifier. The Postgres keyword list now ranks by **BM25** in the same statement (`storage/pg/search-sql.ts`: per-query df over the project's visible rows, idf = ln(1 + (N − df + .5)/(df + .5)), tf from tsvector positions, length norm on distinct lexemes, k1 1.2, b .75). Keyword-only after the change: private A .873 B .723 C .917 D .513 (local FTS5 .898/.746/.905/.542); a title ×2 variant was mixed (A/D up, B down) and was not kept.
- **Session eval artifact fixed:** private session cases sit 4–150 days before the newest row; local-sidecar replays them with `before: now`, the server adapter did not (it saw up to 1,744 future rows). The adapter now replays through `asOf(storage, session time)` (eval-only — the production server always runs at the real now). Private session recall .58 → .884.
- **Entity mode:** `list` and `boost` were identical on synthetic and on private A/B/D; boost was worse on private C (.902 vs .914). `DEFAULT_ENTITY_MODE` stays `list`.
- **Freshness:** production profile (`SERVER_FRESHNESS`, tie-breaker) kept; with BM25 the A gap it caused on synthetic is gone.
- **Session recall CI (coordinator condition 2):** paired bootstrap of per-session recall, server − local-sidecar: synthetic [0, 0] (identical per case); private mean −.032, CI [−.092, .000]. The upper bound is 0, so the CI includes 0 and the gap is accepted under the condition — but it is a **boundary** result: no bootstrap resample gave the server a positive mean difference. A fix cannot be validated on synthetic (no difference there) and tuning on the private corpus is excluded, so no change was made; recorded as a follow-up for Phase 5's session-context work.
- **Gate:** synthetic passes on every set (point estimate ≥ local-sidecar). On the private corpus every set misses by less than its CI half-width (every CI contains 0). Escalated to the coordinator (msg_14dde53a35fe); answer (msg_5d0c75a0ca2c): **accept and record**, no tuning on the private corpus, session CI required (above), entity mode `list` unless boost wins on both corpora (it does not).

### Task 9: HA hardening

**Objective:** Drain, claim release, listener body limit, per-principal rate limit, redacting structured logger, commit LSN.
**Dependencies:** Task 5
**Wave:** 6

**Files:**

- Create: `src/knowledge/server/rate-limit.ts` (+ test; generalises the locate bucket: `RATE_PER_MIN` per `tenant|subject`, default 600, 429 + `retry-after`; plus a per-remote-address bucket `AUTH_FAIL_PER_MIN` (default 60) consulted before `authenticate` for addresses that recently failed, so token guessing and introspection amplification are throttled; both per replica), `src/knowledge/server/log.ts` (+ test; JSON lines, redacts `authorization`, `token`, `secret`, `password`, `cookie` keys and URL userinfo), `src/knowledge/server/lsn.ts` (+ test; compare `X/Y` LSNs. The write LSN is read **after** `sql.begin` resolves (commit), with `pg_current_wal_lsn()`, so it is ≥ the commit record. Read gate: on a primary (`pg_is_in_recovery() = false`) a no-op; on a standby waits ≤ 1 s for `pg_last_wal_replay_lsn() ≥ min`, else 503 `NOT_CAUGHT_UP`)
- Modify: `serve.ts` (+ test; `maxRequestBodySize`, in-flight tracking, `stop()` = stop accepting → drain ≤ `DRAIN_MS` → queue stop releases unprocessed claims → close), `embed/queue.ts` (+ test; abort remaining batch on stop + `releaseEmbedJobs`), `storage/pg/jobs.ts`, `config.ts` (+ test: `RATE_PER_MIN`, `DRAIN_MS`, `EMBED_THREADS`, `CACHE_*`), `embed/provider.ts` (threads), `routes/observations.ts` (`lsn` in write responses), `app.ts`

**Definition of Done:**

- [ ] stop() during a slow request lets it finish (test); claimed-but-unprocessed jobs are claimable immediately by another queue (PG test)
- [ ] 429 after the bucket empties; logs never contain a bearer (test)
- [ ] PG: write response has `lsn` matching `^[0-9A-F]+/[0-9A-F]+$`

**Verify:** `bun test src/knowledge/server`

### Task 10: Metrics, per-stage histograms, readiness detail

**Objective:** `/metrics` (Prometheus text) and instrumentation.
**Dependencies:** Tasks 8, 9
**Wave:** 6

**Files:**

- Create: `src/knowledge/server/metrics.ts` (+ test): counters/gauges/histograms, text exposition
- Modify: `app.ts` (request histogram by route template + status), `search/pipeline.ts` (stages `embed`, `db`, `rank`, `serialize`; plan label `exact|hnsw|none`), `embed/queue.ts` (queue wait = claim − insert, embedding lag = vector stored − insert, document embed seconds), `storage/pg/search-sql.ts` + `storage/types.ts` (return the chosen plan), `serve.ts` (tokens-file gauge + `/readyz` `checks.tokensFile`, failing readiness when `tokens` is a mode and the file is not ok), `routes/meta.ts` (`/metrics`, unauthenticated but access-controlled by `METRICS` = `loopback` (default: only loopback peers) | `public` | `off`; HA.md tells operators to scrape through a sidecar/NetworkPolicy or set `public` on a private network)

**Definition of Done:**

- [ ] `/metrics` exposes the series named in Truth 5; no tenant/project/subject labels (test)
- [ ] `/readyz` includes `tokensFile: {ok, tokens, loadedAt}` and is 503 when the file is invalid

**Verify:** `bun test src/knowledge/server`

### Task 11: Recall canary + plan-choice metric

**Objective:** recall@10 of the routed (HNSW) path vs an exact scan on a fixed query set.
**Dependencies:** Task 10
**Wave:** 6

**Files:**

- Create: `src/knowledge/server/canary.ts` (+ test): queries = a fixed sample of the project's own titles (deterministic by id), vectors embedded once, compares `searchCandidates` vector list under `hnsw` vs forced `exact`; gauge `sentinal_recall_canary`; warn log below 0.95
- Modify: `storage/pg/search-sql.ts` (force-plan option for the canary only), `routes/admin-maintenance.ts` (`POST /v1/projects/{pid}/admin/canary`)
- Test: `src/knowledge/server/canary.pg.test.ts` (seeded 2k rows, `exactMaxRows: 0` → recall ≥ 0.95)

**Definition of Done:**

- [ ] PG canary reports recall@10 ≥ 0.95 with ef_search 150; gauge + log behaviour tested

**Verify:** `SENTINAL_TEST_PG_URL=… bun test src/knowledge/server/canary.pg.test.ts`

### Task 12: Operator CLI

**Objective:** `sentinal knowledge-server tokens create|list`, `namespaces create|list|delete|set-rules`, `projects assign|move|list`, `aliases add|list`.
**Dependencies:** Tasks 3, 5
**Wave:** 7

**Files:**

- Create: `src/cli/commands/knowledge-server-admin.ts` (+ test), `src/cli/commands/knowledge-server-tokens.ts` (+ test)
- Modify: `src/cli/commands/knowledge-server-subcommands.ts` (+ test) — append

**Key Decisions / Notes:** tokens create: `--file` (default `TOKENS_FILE` env), `--id --tenant --subject --scope (repeatable) --namespace (repeatable or *) --project --expires`; writes the hash atomically (tmp + rename, mode 0600), prints the token once to stdout, validates with `TokensFileSchema`. Admin commands connect with `DATABASE_URL` as the app role through `createPgStorage` (RLS applies), `--tenant` default `default`, actor recorded as `cli:<$USER>`; output plain or `--json`.

**Definition of Done:**

- [ ] tokens create → file parses, hash matches printed token, token never written to the file
- [ ] `--help` lists all four groups; admin commands tested against the memory storage via an injected factory, plus one PG smoke

**Verify:** `bun test src/cli/commands/knowledge-server*`

### Task 13: Isolation/security suite

**Objective:** One table-driven suite covering every Phase 4 route: other tenant, other namespace, project-narrowed token, missing scope, alias to a forbidden project, unknown id — 404 parity / 403 scope; plus the PG variant.
**Dependencies:** Tasks 5–7
**Wave:** 7

**Files:** Create `src/knowledge/server/isolation.test.ts`, `src/knowledge/server/isolation.pg.test.ts`

**Definition of Done:** [ ] every route × case asserted; bodies never contain foreign namespace names

**Verify:** `bun test src/knowledge/server/isolation*`

### Task 14: Zitadel PAT introspection check

**Objective:** Prove (or document) that Zitadel PAT introspection yields tenant + roles; add the subject→grants fallback at the `resolveGrants` seam if not.
**Dependencies:** Task 9
**Wave:** 7

**Files:**

- Create: `tests/load/zitadel/bootstrap.sh` (compose: zitadel + postgres, FirstInstance machine user + PAT, project + roles, introspection API app), `src/knowledge/server/zitadel.e2e.ts` (opt-in `SENTINAL_TEST_ZITADEL=1`), `src/knowledge/server/subject-grants.ts` (+ test; `OIDC_SUBJECT_GRANTS_FILE` → `ClaimMapping.resolveGrants`, used only when claims lack tenant/roles, fail closed otherwise)
- Modify: `src/knowledge/server/config.ts` (wire the mapping)

**Key Decisions / Notes:** Timebox ~1 h on the container. Check Zitadel's bootstrap env and introspection docs with Context7 first. If the container is not feasible, the fallback module is still shipped and tested with `fake-idp.ts`, and this plan records why.

**Definition of Done:** [ ] real (or documented) introspection result recorded; fallback tested; PATs without a mapping remain refused

**Verify:** `bun test src/knowledge/server/subject-grants.test.ts`

**Measured (2026-12-18, `ghcr.io/zitadel/zitadel:latest` + Postgres 17, `tests/load/zitadel/bootstrap.sh`, within the timebox):**

- Introspection of the FirstInstance machine user's PAT (API app, basic auth) returns `active`, `sub`, `aud` = [API client id, project id], `scope` (the project's role scopes), and **both** `urn:zitadel:iam:org:project:roles` and `urn:zitadel:iam:org:project:<id>:roles`, keyed by the granting org id (project with role assertion on). It does **not** carry `urn:zitadel:iam:user:resourceowner:id`, so the default mapping refuses every PAT ("token lacks the tenant claim"), and `resolveGrants` cannot help: `mapClaims` checks the tenant before any resolver (and `src/knowledge/auth/**` is out of this plan's scope).
- Reserved `urn:zitadel:iam:*` claims cannot be set by an action, so the bootstrap adds a Zitadel **action** on the customise-token flow (pre-userinfo, which introspection uses, and pre-access-token) setting `knowledge_tenant` = the user's org. With `OIDC_TENANT_CLAIM=knowledge_tenant` the PAT maps to tenant = org, subject = user id, scopes from roles (`knowledge:write` granted → exactly `knowledge:write`). Operators need this action (or an IdP that asserts the tenant) for PATs.
- Fallback shipped anyway: `OIDC_SUBJECT_GRANTS_FILE` (`subject-grants.ts`, wired in `config.ts`, requires `AUTH=oidc`, read once, errors name the path only) for tokens whose claims carry no roles (e.g. role assertion off). Role claims win; an entry applies only on a matching tenant; an unmapped subject keeps no scope (fail closed).
- `src/knowledge/server/zitadel.e2e.ts` (opt-in): 4 pass on a fresh bootstrap — default mapping refuses, `knowledge_tenant` maps tenant + roles, role claims beat a subject-grants entry, an unknown opaque token is refused.

### Task 15: k6 suite, SLO gate, tuning, HA.md

**Objective:** Measure the master SLO table; gate on split replicas; tune ef_search / threads / pool / exact threshold.
**Dependencies:** Tasks 8–11
**Wave:** 8

**Files:**

- Create: `tests/load/seed.ts` (seed N rows into a project with synthetic clustered vectors + FTS text, via the owner role in bulk), `tests/load/lib.js`, `tests/load/search.js`, `tests/load/session-start.js`, `tests/load/mixed.js` (bursts + searches + writes; cold vs warm cache via `x-sentinal-cache: bypass`… or unique queries), `tests/load/thresholds.js` (SLO table as k6 thresholds), `tests/load/run.sh` (starts `--role api` + `--role embed` against a DB, runs k6 in Docker, writes summaries), `tests/load/README.md`, `src/knowledge/server/HA.md`
- Modify: `config.ts` defaults if tuning changes them

**Definition of Done:**

- [ ] Recorded table: p50/p95/p99 per SLO row at 1k/10k/100k (cold/warm), embedding lag, write ack, split vs `--role all`
- [ ] Gate: search p99 on the split `api` replica during an embed batch meets the master SLOs (p95 ≤ 80 ms ≤10k, ≤150 ms at 100k); failures are recorded with cause
- [ ] HA.md documents the role split, drain, rate-limit scope, LSN contract, `--role all` guidance

**Verify:** `bash tests/load/run.sh`

**Measured (2026-12-18, `tests/load/run.sh`; hardware: one Apple Silicon laptop, Postgres 17 + pgvector and k6 in Docker and the server replicas all sharing its CPU — not dedicated hardware).** Seeded projects of 1k / 10k / 100k rows (synthetic clustered vectors, so the vector half measures latency only); 20 searches/s per scenario (warm = repeated queries, cold = unique ones), session start at 10 req/s, mixed = 20 searches/s + 20 writes/s for 60 s. Run 2 = after the search fix (embed replica 1 thread / 500 ms poll). Run 5 = final: plus the tuned embed replica (`EMBED_THREADS=0`, 100 ms poll), the hang fix below and `run.sh` resetting the 10k project between phases (runs 3–4 are discarded: run 3 hit the hang, and in run 4 repeated runs had grown the "10k" project to 27k rows with an embed backlog that starved every phase). Same-host contention still makes runs noisy.

| SLO row (target) | Run 2 p50 / p95 / p99 ms | Run 5 p50 / p95 / p99 ms | Gate (run 5) |
| --- | --- | --- | --- |
| Search 1k cold (p50 ≤ 30, p95 ≤ 80) | 46 / 55 / 65 | 45 / 62 / 126 | **FAIL** (p50) |
| Search 1k warm | 35 / 70 / 157 | 33 / 60 / 72 | **FAIL** (p50) |
| Search 10k cold (p95 ≤ 80) | 122 / 149 / 286 | 109 / 133 / 204 | **FAIL** |
| Search 10k warm | 94 / 125 / 172 | 85 / 110 / 132 | **FAIL** |
| Search 100k cold (p95 ≤ 150) | 166 / 1,285 / 1,909 | 149 / 1,211 / 2,151 | **FAIL** |
| Search 100k warm | 219 / 1,887 / 2,579 | 238 / 3,318 / 3,875 | **FAIL** |
| Search 10k during embed batch, split `api` (the gate) | 120 / 162 / 449 | 111 / 133 / 320 | **FAIL** |
| Search 10k during embed batch, `--role all` | 115 / 216 / 320 | 98 / 128 / 182 | **FAIL** |
| Session context (p95 ≤ 200) | 122 / 137 / 325 | 71 / 89 / 133 | pass |
| Session context 304 (p95 ≤ 20) | 6 / 12 / 32 | 6 / 20.5 / 30 | **FAIL** (by 0.5 ms) |
| Write ack, split (p95 ≤ 50) | 16 / 38 / 251 | 18 / 36 / 150 | pass |
| Write ack, `--role all` (p95 ≤ 50) | 15 / 25 / 92 | 16 / 24 / 62 | pass |
| Query embedding, server stage (p95 ≤ 15) | 3.6 / 16.6 / 23.4 (api, mixed) | 3.5 / 8.8 / 20.3 (api, mixed); 9.5 / 23.6 / 24.8 (search phase) | pass in mixed, **FAIL** in the search phase |
| Embedding lag, split (p95 ≤ 2 s) | 714 / 2,118 / 2,429 | 145 / 246 / 460 | pass |
| Embedding lag, `--role all` | 26 / 49 / 240 | 26 / 49 / 150 | pass |
| Recall canary (≥ 0.95) | 1.0 (Task 11, 2k random vectors, ef 150) | | pass |

- **Search fix found by the suite (committed 7264b6e):** the candidate statement materialized every visible row of the project (`base` CTE, content and tsvectors) and BM25 computed tf for every matching row — ~2 s per query at 100k. Now each branch filters `observations` itself and carries ids only, and BM25 runs in two passes (tf = 1 for every match, exact tf for the top `limit × 20`). Keyword lists are **identical** to the previous statement on all 210 synthetic and 216 private eval queries (factor 10 changed 3 private ones, 20 none); single-query latency 10k ~300 → ~90 ms, 100k ~2,000 → ~270 ms.
- **Gate result: FAILS for search** at 1k p50, 10k p95 and 100k p95 (also, marginally, session-304 p95 20.5 ms vs 20 and the query-embedding stage p95 in the search phase, 23.6 ms vs 15 — CPU shared with Postgres and k6; 8.8 ms in the mixed phase). **Cause:** matching and scoring very common query terms (a term in most rows makes BM25 visit most of the project; real queries have them too — on the private corpus the median query's most frequent term is in ~⅓ of the rows). **User decision (2026-12-18): accept and defer** — the master-plan targets are unchanged; the coordinator adds a binding carry-over at merge: common-term pruning (MaxScore-style / term statistics) plus a re-measurement on dedicated hardware. Pruning is not implemented in Phase 4.
- **Split vs combined:** on one host the split does not buy latency (same cores, same Postgres; the embed replica learns of writes only by polling — `Bun.SQL` has no `LISTEN`). With 1 thread / 500 ms poll the split's embedding lag missed its SLO (p95 2.1 s); `EMBED_THREADS=0` + `EMBED_POLL_MS=100` on the embed replica fixed it (run 5: 246 ms). HA.md recommends the split as the production default for isolation on separate nodes.
- **Defect found and fixed by the suite — writes that never returned (coordinator: investigate ≤ 60 min, then guards):** on a `--role all` replica under the mixed load a few `POST /observations` hung forever (23 of 760 in the reproduction, interleaved with completing ones) and SIGTERM never exited. Traced to the commit-LSN read, a **plain pooled** `Bun.SQL` query that occasionally never resolved while every transactional statement kept working (connections idle in Postgres; only with the event loop blocked by inference — a 46k-op pool stress without such blocks was clean). Fix: the WAL reads (`wal.ts`) and the queue's claim/fail/release (`jobs.ts`) run in `sql.begin`; after it 3 of 3 reproduction runs were clean (3,263 writes; before: hung in 3 of 5). Guards kept regardless: `WRITE_TIMEOUT_MS` (default 30 s, every authenticated non-GET route except `/admin/`, applied by the dispatcher) → 503 `WRITE_TIMEOUT` (new `server-errors` code; a retry with the same uid replays a write that did commit) and `shutdown.ts` force-exits 1 after `DRAIN_MS + 15 s`. Not root-caused inside Bun (1.3.10); recorded in HA.md.
- **Follow-ups from code review (not changed in Phase 4):** (1) on the HNSW route the vector list takes the index's top `limit × 4` chunks before the type/author/validity/visibility filters (design since Phase 2, master plan "Server performance"), so a filtered search on a >30k-row project can return fewer vector candidates than `limit` (the keyword list is unaffected; the recall canary uses unfiltered queries) — candidate fix: iterative scan with the filters inside, or exact fallback when filters are set; (2) the BM25 `st` CTE counts every visible row of the project per query — part of the deferred common-term / term-statistics work.

## Deviations from the stub / master plan (proposed)

1. **Auto-promotion runs at use time, not as a background job.** Only the author can read (and so raise `use_count` of) a private row, so evaluating the threshold inside the author's own `markUsed` transaction is equivalent and needs no RLS bypass. Rows already over a newly set threshold are promoted on their next use.
2. **Protocol file names** `server-{admin,specs,notifications,team,errors}.ts` satisfy both the master's `server-*` prefix and the brief's per-resource prefix.
3. **Extra error codes** in `server-errors.ts` (the Phase 2 `ERROR_CODES` file is not edited).
4. **Recall canary is admin-triggered** (and run by the load suite), not periodic: listing large projects across tenants would need an RLS bypass.
5. **`--role all` embed throttling:** no new throttle (a running ONNX chunk cannot be pre-empted; smaller batches do not shorten the gap). `EMBED_THREADS` is exposed; latency-sensitive deployments use the split, documented in HA.md.
6. **HA docs** live in `src/knowledge/server/HA.md` (Phase 7 owns `docs/knowledge-server-operations.md`).
7. **Admin CLI talks to Postgres directly** (as the app role, through the storage API with RLS), so Phase 7's post-install Job needs no admin token.
