# Client Sync + Knowledge CLI Implementation Plan

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 4

## Summary

**Goal:** Sync the remaining centralized data (spec snapshots/events, notifications, the shared flag and team metadata) between the local sidecar and the knowledge server, harden the client against the Phase 4 error/LSN contract and the Phase 5 security carry-over, and ship the `sentinal knowledge` CLI (`login`, `logout`, `servers`, `assign`, `status`, `flush`, `push`, `promote`, `dead-letters`) plus the `doctor` and `project id` knowledge reports.
**Context:** Master plan `docs/plans/2026-12-18-distributed-knowledge-server.md` (D1–D11, cross-phase contracts). Builds on Phase 5's client (`src/knowledge/client/`, merged `3befb99`) and Phase 4's endpoints (`src/knowledge/protocol/server-*.ts`, merged `deb942a`).
**Dependencies:** Phases 4, 5
**Architecture:** Everything new lives in `src/knowledge/client/` (sync modules, transport hardening, CLI engines) and `src/cli/commands/knowledge*` (thin commander wrappers). Spec sync is **state-based** (a per-spec snapshot hash + event watermark per principal scope) and is triggered by a listener `SpecStore.syncFromPlanFile` fires plus the drainer's interval/flush. Notifications are **mirrored** from the server into the local `notifications` table so both targets' existing session-start digest shows them. Outbox rows gain a **binding** (server url, principal scope, project key/id/namespace) checked again at drain time; mismatches go to a dead-letter table. Client-owned tables come from a V18 migration (coordinator change).
**Tech Stack:** Bun, TypeScript, `bun:sqlite`, zod 4, commander, `fetch`, Phase 4 protocol schemas, Phase 1 `portableIdForProjectKey`, Phase 9 `normalizePaths`, Phase 2/4 `makeApp()` fake server.

## Scope

### In Scope (the stub's Scope and every Carry-over section — binding)

- Client sync: spec snapshots + events (trigger: `SpecStore.syncFromPlanFile` and spec events), notifications for the session-start digest, `memory_share` / `memory_save({shared})` → server shared flag (file channel stays), restore merges server-side shared memory (server `core` items) with the file channel.
- `spec_metrics` falls back to server history when the local DB has no such spec.
- `sentinal knowledge login [--route]` (OAuth 2.0 device flow, per-route token store 0600 under `SENTINAL_HOME`, refresh), `logout`, `servers`, `assign [--server] [--namespace]`, `status`, `flush [--timeout]`, `push [--map] [--server] [--namespace] [--non-interactive] [--dry-run]`, `promote <id>`.
- D11 team features: `memory_save.visibility`, `memory_search`/`memory_timeline` `author` (+ author shown), `memory_share` promotes private → team and sets shared, `push` visibility defaults + path normalization (reuses Phase 5 `toCreatePayload`).
- `sentinal project id` prints the resolved server and namespace (and how).
- `sentinal doctor` knowledge checks: route resolution, reachability, auth, protocol/model compatibility, non-portable id warning, outbox/dead-letter warning; transformers v3 availability and re-embed progress (Phase 10 carry-over).
- Phase 5 carry-overs: **drain-time scope re-check + dead-letter (security, binding)**, SIGTERM flush in `src/cli/commands/sidecar.ts`, per-route stats + remote decay/prune in `memory_maintain`, `push` backfill below the watermark, login store `$SENTINAL_HOME/knowledge-tokens/<name>.json`, remote usage of search hits.
- Phase 4 carry-overs: sync against `server-{specs,notifications,team,admin}.ts`; error codes (`WRITE_TIMEOUT` → retry with the same uid, `NOT_CAUGHT_UP` → retry, `MODEL_NOT_READY` → back off); `MIN_LSN_HEADER` read-your-writes; remote `memory_maintain`/stats through `POST /v1/projects/{id}/admin/maintain`.
- Shipped prose for the changed payloads: `targets/{claude-code,opencode}/rules/{sentinal-memory,team-sharing,mcp-servers}.md`.
- `src/memory/shared.ts` split (409 lines → < 400).

### Out of Scope

- Server code (`src/knowledge/server/**`), the server admin CLI (`src/cli/commands/knowledge-server*.ts`), existing protocol files.
- A server endpoint listing a caller's writable namespaces, and a dedicated usage endpoint (see Deviations 9, 10 — follow-ups).
- README / `docs/knowledge-server.md` / `.sentinal/rules/**` (Phase 8). No MCP tool is added, so no tool counts change.
- Syncing TDD cycles, worktrees, sessions (D1).

## Deviations (need coordinator approval)

1. **Unowned sidecar wiring (a few lines each; logic stays in `src/knowledge/client/`):**
   - `src/sidecar/memory-routes.ts` + `src/sidecar/client-routes-memory.ts`: pass `visibility`, `shared`, `author` through; new `POST /memory/share` (handles → server share/promote). Old sidecars ignore the new optional fields; the MCP tool falls back to the file channel when the route is absent (404).
   - `src/sidecar/spec-routes.ts`: `/spec/metrics` asks the knowledge client when the local result has `spec: null`.
   - `src/sidecar/session-routes.ts`: `POST /session` awaits a bounded (≤ 1.5 s) notification mirror for the session's project before answering, so Claude Code's SessionStart digest (which reads the store right after `createSession`) sees server notifications. Never fails or delays beyond the bound.
   - `src/cli/commands/sidecar.ts`: SIGTERM/SIGINT handler awaits `flushBeforeStop` (≤ 5 s) before `process.exit` (named by the Phase 5 carry-over).
   - `src/memory/maintain-mcp-tools.ts` (Phase 5's file): routed decay/prune/stats go to the server admin endpoint (replacing the "requires knowledge:admin" note) — named by the Phase 4/5 carry-overs.
   - `src/knowledge/client/token.ts` is owned (`src/knowledge/client/**`), but note the behaviour change: `principalScope` input for login servers becomes the stable login identity (Deviation 4).
   - **New files outside the listed paths:** `src/memory/shared-gitignore.ts` and `src/memory/share-mcp-tools.ts` (the required `shared.ts` split; `shared.ts` re-exports both), `src/memory/prose-payloads.test.ts`, and tests next to the deviated files (`src/sidecar/{spec-routes,session-routes,memory-routes-remote}.test.ts`, `src/cli/commands/sidecar-shutdown.test.ts`, `src/memory/maintain-mcp-tools.test.ts`).
2. **(Changed by the coordinator) V18 migration.** `src/memory/migrations-v18.ts` (registered in `src/memory/migrations.ts`, `DB_CONSTANTS.SCHEMA_VERSION` 18 in `src/memory/types.ts`) creates `knowledge_outbox_binding`, `knowledge_dead_letter`, `knowledge_spec_sync`, `knowledge_notification_mirror` in `memory.db`. Its exported `ensureOutboxSyncTables(db)` applies the binding + dead-letter DDL to a separate `<SENTINAL_KNOWLEDGE_OUTBOX_DIR>/outbox.db`, called next to `ensureOutboxTable` in `openOutbox`.
3. **Spec sync is state-based, not outbox rows.** A snapshot is an idempotent upsert per `(project, slug)`, so the client stores `snapshot_hash` + `event_watermark` per `(scope, spec key)` and re-sends what differs; nothing is queued per change. Event uids are **deterministic UUIDv7s** (`at` ms timestamp + sha256(`projectId|slug|localEventId`) bits), so a lost watermark or a token rotation replays as server `duplicates`, never as copies. Only specs of routed projects are synced; `knowledge push` also syncs the specs of the projects it pushes.
4. **Binding re-check rules (security carry-over).** Every outbox enqueue writes a binding `{url, scope, projectKey, projectId, namespace}`. `scope` is the principal scope — the client's only tenant/subject proxy — made **stable across a login refresh**: for a `login: true` server it is `principalScope(url, "login:" + identity)`, where `identity` = `issuer|sub|tenant` from the device-flow id_token (tenant = the `oidc.tenantClaim` value, default Zitadel's `urn:zitadel:iam:user:resourceowner:id`, empty when absent) when an id_token is present, else a `loginId` UUID created by `knowledge login` and kept across refreshes (a new login gets a new one, so any re-login without an id_token dead-letters); for every other credential it stays Phase 5's `principalScope(url, bearer)`. (This also fixes a latent Phase 5 bug: a refresh would otherwise orphan every handle and cache row issued before it.) At drain time a row of **any kind** is moved to `knowledge_dead_letter` when: the route's current url differs; or the current scope differs (a different token may be another tenant, where remote id N is someone else's row and a create would land data in another tenant — this **overrides** the Phase 5 note that creates drain after a rotation); or the row's project key now resolves to a different route, project id, or namespace (a `null` bound namespace — auto-assign on first write — accepts the namespace the server then assigned); or the row has no binding. When the project cannot be resolved right now (network), the row waits (transient), it is never sent unchecked. A static-token rotation therefore dead-letters queued rows; `sentinal knowledge dead-letters --requeue <id>` re-binds them deliberately (for a patch/delete it prints url, project and remote id and requires `--yes`). Each pass raises one `knowledge-dead-letter` warning per project, written to the memory DB's `notifications` with `projectPath` = the bound project key (so the session digest shows it).
5. **Writes keep `visibility` locally.** `memory_save({visibility})` stores it in V17's `observations.visibility` for local-only projects too, so a later `push` honours it; local responses are otherwise unchanged. `author` on a local-only project returns the unfiltered local results plus a note (local rows have no author).
6. **Server shared flag mirrors the file channel's type rule** (decision/discovery/pattern only). `memory_share` on a handle: private → `POST …/promote`, then `POST …/share {shared:true}`; the file channel write still happens. Local ids keep today's behaviour exactly.
7. **Remote usage of search hits** (carry-over): no server usage endpoint exists, and `GET /v1/projects/{id}/observations?ids=` marks rows used. With `recordUse: true` (and for the handles a remote `/context` rendered), the client fires one background `GET …/observations?ids=` (≤ 100 ids, 3 s, never awaited by the caller) and caches the rows it returns (warms `memory_get`).
8. **Login configuration.** A `login: true` server gains an optional `oidc: { issuer, clientId, scope?, audience? }` object, parsed by a new client-side schema (`src/knowledge/client/login-config.ts`); the existing `client-config.ts` is not edited and its zod object strips the key, so older sidecars ignore it. `--issuer`/`--client-id` flags override. Discovery via `<issuer>/.well-known/openid-configuration` (`device_authorization_endpoint`, `token_endpoint`), RFC 8628 polling (`authorization_pending`, `slow_down`, `expired_token`, `access_denied`), `scope` default `openid offline_access`. The store adds `refreshToken`, `tokenEndpoint`, `clientId`, `issuer`, `identity` (`issuer|sub` from the id_token, unverified — a label for the binding scope, never an authority) and `loginId` to Phase 5's `{accessToken, expiresAt?}` (`bearerFor` reads only the first two). Refresh: the sidecar's knowledge client refreshes login tokens expiring within 5 min on start and on each drain tick; every `knowledge` CLI command refreshes first.
9. **Writable namespaces for `assign`/`push` prompts.** There is no non-admin server endpoint listing them. The prompt lists the union of: the server's `GET /v1/admin/namespaces` (only if the caller is admin), the `writableNamespaces` of a 409 `PROJECT_UNASSIGNED` seen for that project, the server's `defaultNamespace`, and the current association; the user may also type a name (the server's `PUT …/assignment` decides). Follow-up suggested: `GET /v1/namespaces?access=write` on the server.
10. **Doctor:** knowledge findings are warnings (exit code unchanged) — except a server answering an incompatible protocol, which exits 1 like an artifact mismatch.
11. **Extra subcommand** `sentinal knowledge dead-letters` (Deviation 4).

## Approval (2026-12-18)

The plan was sent to the coordinator (`ask` msg_4d6c71c9cf5a). Orca first reported the coordinator stopped (the worker self-approved), then the coordinator answered (msg_f20d99f899fd): **APPROVED with changes (binding):**

- **D1** approved as wiring-only edits; each edit minimal with tests beside it. The `POST /session` mirror is strictly bounded (≤ 1.5 s), fails open, and makes zero network calls without a configured server.
- **D2 CHANGED:** no ad-hoc tables in `memory.db`. A **V18 migration** (`src/memory/migrations-v18.ts`, registered in the runner, `SCHEMA_VERSION` 18) creates the client-owned tables; the same DDL is applied to a separate `outbox.db` the way Phase 5 applies `ensureOutboxTable`. Migration tests use `$TMPDIR` copies only.
- **D3** approved.
- **D4** approved, including dead-lettering creates. The stable login scope includes server url + tenant + subject (`issuer|sub|tenant`), so a re-login as another user or tenant dead-letters. Dead letters are never auto-deleted or auto-requeued; every requeue re-runs the binding check; patch/delete requeue needs `--yes`; notifications and CLI output show ids and counts, never memory content. Tests: url change, tenant change, subject change, project re-route, OIDC refresh (no dead letter).
- **D5, D6** approved. **D7** approved as a stopgap (background, bounded, best-effort; server usage endpoint is a coordinator follow-up). **D8** approved: tokens only in `$SENTINAL_HOME/knowledge-tokens/<name>.json` (0600), never logged; refresh failures surface as doctor/CLI warnings, never a crash; device flow only against the configured issuer. **D9** approved (server follow-up recorded). **D10** approved.
- `targets/*/rules`: both targets identical; run `src/cli/target-parity.test.ts`, regenerate baselines only for changed files.

## Context for Implementer

- **Patterns to follow:**
  - Phase 5 client: `src/knowledge/client/index.ts` (`createKnowledgeClient` facade, `Core`, `serverHandle`, `drain`, `flushAll`), `backend*.ts` (handles, outbox rules), `drain.ts`, `outbox.ts`, `resolve.ts`, `http-transport.ts` (retry/health), `http.ts` (endpoints).
  - Fake server: `src/knowledge/server/testing/app-fixture.ts` `makeApp()` — inject `app.fetch` as the client's `fetch`; principals by `Authorization: Bearer <name>`.
  - Server route paths: `routes/specs.ts` (`PUT/GET /v1/projects/{pid}/specs/{slug}`, `POST …/events`, `GET …/metrics`), `routes/notifications.ts` (`GET|POST /v1/projects/{pid}/notifications`, `GET /v1/namespaces/{ns}/notifications`, `POST /v1/notifications/read`), `routes/team.ts` (`POST …/observations/{id}/share|promote`), `routes/admin-maintenance.ts` (`POST /v1/projects/{pid}/admin/maintain`), `routes/meta.ts` (`PUT /v1/projects/{pid}/assignment`), `routes/admin-namespaces.ts` (`GET /v1/admin/namespaces`).
  - CLI: `src/cli/commands/knowledge-server.ts` (commander structure, lazy imports), `project-id.ts`, `doctor.ts` (`runDoctor` pure over deps).
  - Sidecar route shape: `memory-routes.ts`; client methods in `client-routes-memory.ts`.
- **Conventions:** < 400 lines per module, a `*.test.ts` per module, injected `fetch`/`now`/`env`/`homedir`/`readFile`/`ask`; never log tokens (`redactSecrets`); tests use a temp `SENTINAL_HOME` and DBs opened by explicit temp path, never `~/.sentinal`; `bunx prettier --write` touched files.
- **Key facts:**
  - `SpecSnapshotSchema` is `.strict()`; title ≤ 500, ≤ 500 tasks; events ≤ 100 per POST, payload ≤ 16 KiB; slug regex `^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$`.
  - Notifications: project list needs read; namespace-global list exists; read state is per principal subject; `POST /v1/notifications/read {ids ≤ 200}`.
  - `ServerErrorBodySchema` (server-errors.ts) widens `ErrorBodySchema`; today's transport parses only the narrow one, so a `WRITE_TIMEOUT` body becomes code `HTTP`.
  - `LSN_HEADER = "x-sentinal-lsn"` on write responses, `MIN_LSN_HEADER = "x-sentinal-min-lsn"` on reads; LSN format `X/Y` hex (compare as two hex ints).
  - Handles (≥ 2^40) are the ids callers see for routed rows (`knowledge_handles`, scoped by principal).
  - `portableIdForProjectKey(pathKey)` maps a local key to an id; a missing checkout → `pidl_` (non-portable → unmappable for push).
- **Gotchas:**
  - `src/sidecar/client.ts` / `store-observations.ts` are at the length limit — add to `client-routes-memory.ts` only.
  - `session-notifications.ts` is bundled into the OpenCode plugin: no `bun:sqlite` imports.
  - Rules in `targets/*/rules/` must stay identical between targets (`target-parity.test.ts`); commands/skills are not touched (parity baselines unchanged).
  - `MemoryService(store)` without options does not load the model — safe for CLI processes.

## Runtime Environment

- No service to run for unit tests (fake server in-process). Optional PG test reuses Phase 2's `pg-harness.ts` (`SENTINAL_TEST_PG_URL`, own container name `sentinal-p6-pg`, port 55461), skipped with a reason otherwise.

## Assumptions

- `makeApp()` serves the Phase 4 spec/notification/team/admin routes with the fake auth principals (`alice`, `bob`, `admin`…) — Tasks 4, 5, 6, 8, 15.
- `createSession` through the sidecar happens before Claude Code's SessionStart reads notifications (`src/hooks/session-start.ts:45-69`) — Task 5.
- `SpecStore.syncFromPlanFile` runs in the sidecar for plan syncs from MCP tools/hooks (`spec-routes.ts:120`); out-of-process writers are covered by the interval sweep — Task 4.
- A token issued by the device flow is accepted by the server's OIDC path (Phase 3/4); the test uses a fake IdP — Task 9.

## Testing Strategy

- **Unit:** every new module with injected fetch/time/env/prompts; transport error-code/LSN behaviour with a scripted fetch; dead-letter rules with a repointed route and a rotated token; deterministic event uid; device-flow state machine against a fake IdP.
- **Integration:** client ↔ `makeApp()` for spec push/metrics, notification mirror + mark-read, share/promote, admin maintain, assign, push; sidecar routes for `/memory/share`, `/spec/metrics` fallback, `/session` mirror; CLI engines driven as functions (`runKnowledgeX(deps)`), commander only prints.
- **E2E (client):** two temp homes + different workspace paths, same origin, one fake server: spec synced by A is read by B's `spec_metrics`; a notification posted by A appears once in B's digest; `push` of pre-existing rows; route repoint → dead letter.
- **Invariance:** existing `src/knowledge/client/local-mode.test.ts` and memory/sidecar suites unchanged; no network without config.

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| --- | --- | --- | --- |
| Queued delete lands on another tenant's row after a token/url change | Medium | High | Binding + drain-time re-check (Deviation 4), tested for url change, token rotation, association change, unbound row |
| Session start slowed by the notification mirror | Medium | Medium | ≤ 1.5 s bound, skipped when the route is down, memoized per project per 60 s |
| Spec sync floods the server every drain tick | Low | Medium | Hash/watermark diff: unchanged specs send nothing; only routed projects |
| Push sends to the wrong project/server | Low | High | Discovery first, explicit prompt on ambiguity, `--non-interactive` skips, `--dry-run`, unmappable keys reported not guessed |
| Login token leaks into logs/errors | Low | High | Errors via `redactSecrets`; store 0600; tests grep output for the token |
| File-length breaches (`index.ts` 371, `http.ts` 238, `memory-routes.ts` 282) | High | Low | New modules (`http-sync.ts`, `client-sync.ts`, `backend-team.ts`); facade grows by wiring only |

## Pre-Mortem

1. **Spec sync never fires in production** (Task 4) because the listener is registered on a different module instance than the one `SpecStore` imports, or only the CLI path syncs. → Trigger: the sidecar integration test that `POST /spec/sync`s a plan sees no `PUT …/specs/…` on the fake server.
2. **Dead-letter check rejects every legitimate row** (Task 2) because the binding scope is computed from a bearer read at a different time than the drain's. → Trigger: the drain test "same url, same token" moves a row to dead letters.
3. **Mirrored notifications show twice** (Task 5): mirror on session create and on the interval both insert. → Trigger: the mirror test calling sync twice finds two local rows.

## Execution Waves

Single worker: waves are sequential groups, and tasks inside a wave also run one after another. Their files are disjoint except `src/knowledge/client/index.ts` (the facade), which Tasks 4, 5 and 6 each extend by a few wiring lines — safe because nothing runs in parallel (`plan_impact` flags this overlap; it is intentional).

**Wave 1** — client foundations: Task 1 (transport: error codes, LSN, sync endpoints), Task 3 (resolution `via` + assign).
**Wave 2** — security + schema: Task 2 (sync tables, binding, drain re-check, dead letters).
**Wave 3** — sync: Task 4 (spec sync + metrics fallback), Task 5 (notification mirror), Task 6 (team features in the client).
**Wave 4** — surfaces: Task 7 (sidecar + MCP tools + shared.ts split), Task 8 (remote maintain), Task 9 (login/logout/refresh).
**Wave 5** — CLI: Task 10 (knowledge CLI: servers/assign/status/flush/promote/dead-letters), Task 13 (SIGTERM flush).
**Wave 6** — Task 11 (push), Task 12 (project id + doctor).
**Wave 7** — Task 14 (shipped prose), Task 15 (E2E proof + invariance).

## Goal Verification

### Truths

1. `grep -n "MIN_LSN_HEADER" src/knowledge/client/http-transport.ts` matches, and `http-transport.test.ts` proves a 503 `WRITE_TIMEOUT` create is retried with the same `uid` and a read after a write carries `x-sentinal-min-lsn`.
2. `drain.test.ts`: a queued delete whose route url changed, or whose token changed, is in `knowledge_dead_letter` and was never sent (fake fetch saw no DELETE).
3. Against `makeApp()`: `SpecStore.syncFromPlanFile` on a routed project results in `GET /v1/projects/{pid}/specs/{slug}` returning the plan's title and tasks; a second home's `/spec/metrics` returns it with an empty local DB.
4. A server notification for the project appears exactly once in `surfaceSessionNotifications`' digest and is marked read on the server afterwards.
5. `sentinal knowledge --help` lists `login logout servers assign status flush push promote dead-letters`; `knowledge flush` exits 1 and prints the count when items remain.
6. `memory_save` schema has `visibility`; `memory_search` and `memory_timeline` schemas have `author` (grep in `write-mcp-tools.ts` / `mcp-tools.ts`), and `targets/*/rules/sentinal-memory.md` documents both.
7. `wc -l src/memory/shared.ts` < 400.

### Artifacts

| Artifact | Provides | Exports |
| --- | --- | --- |
| `src/knowledge/client/http-sync.ts` | spec/notification/team/admin/assign endpoints | `SyncEndpoints` |
| `src/memory/migrations-v18.ts` | client-owned tables (V18) | `migrateV18`, `ensureOutboxSyncTables` |
| `src/knowledge/client/dead-letter.ts` | binding re-check + dead letters | `checkBinding`, `DeadLetterStore` |
| `src/knowledge/client/spec-sync.ts` | spec push + metrics fallback | `syncSpecs`, `remoteSpecMetrics`, `eventUid` |
| `src/spec/sync-hooks.ts` | spec change listener | `onSpecSynced`, `emitSpecSynced` |
| `src/knowledge/client/notify-sync.ts` | notification mirror | `syncNotifications` |
| `src/knowledge/client/backend-team.ts` | share/promote/usage | `shareObservation`, `recordRemoteUse` |
| `src/knowledge/client/admin.ts` | remote maintain/stats | `remoteMaintain` |
| `src/knowledge/client/login.ts`, `login-config.ts`, `login-refresh.ts` | device flow, refresh | `deviceLogin`, `refreshLogins` |
| `src/knowledge/client/assign.ts` | discovery + assignment | `assignProject`, `writableNamespaces` |
| `src/knowledge/client/push.ts` | D8 migration | `planPush`, `runPush` |
| `src/cli/commands/knowledge.ts` + `knowledge/*.ts` | client CLI | `registerKnowledgeCommand` |
| `src/cli/commands/doctor-knowledge.ts` | doctor checks | `knowledgeDoctorLines` |

### Key Links

| From | To | Via | Pattern |
| --- | --- | --- | --- |
| `src/spec/store-sync.ts` | `src/spec/sync-hooks.ts` | listener | `emitSpecSynced\(` |
| `src/knowledge/client/index.ts` | `spec-sync.ts` | drain cycle + listener | `syncSpecs\(` |
| `src/knowledge/client/drain.ts` | `dead-letter.ts` | re-check | `checkBinding\(` |
| `src/sidecar/session-routes.ts` | `notify-sync` via client | session create | `syncNotifications\(` |
| `src/sidecar/spec-routes.ts` | client | metrics fallback | `specMetrics\(` |
| `src/cli/index.ts` | `knowledge.ts` | registration | `registerKnowledgeCommand` |
| `src/cli/commands/sidecar.ts` | `knowledge-context.ts` | SIGTERM | `flushBeforeStop` |
| `src/memory/maintain-mcp-tools.ts` | `admin.ts` | remote maintain | `remoteMaintain\(` |

## Progress Tracking

- [x] Task 1: Transport — server error codes, LSN read-your-writes, sync endpoints (Wave 1)
- [x] Task 3: Resolution `via` + assign + writable namespaces (Wave 1)
- [x] Task 2: Sync tables, outbox binding, drain-time re-check, dead letters (Wave 2)
- [x] Task 4: Spec sync + `spec_metrics` fallback (Wave 3)
- [x] Task 5: Notification mirror for the session digest (Wave 3)
- [x] Task 6: Team features in the client (visibility, shared, author, share/promote, remote usage, shared in restore) (Wave 3)
- [x] Task 7: Sidecar + MCP tools + `shared.ts` split (Wave 4)
- [x] Task 8: Remote `memory_maintain` + per-route stats (Wave 4)
- [x] Task 9: `knowledge login` / `logout` + token refresh (Wave 4)
- [x] Task 10: `knowledge servers|assign|status|flush|promote|dead-letters` + CLI registration (Wave 5)
- [x] Task 13: SIGTERM flush in the sidecar CLI (Wave 5)
- [x] Task 11: `knowledge push` (D8 + backfill) (Wave 6)
- [x] Task 12: `project id` + `doctor` knowledge checks (Wave 6)
- [x] Task 14: Shipped prose (Wave 7)
- [x] Task 15: Client E2E proof + invariance (Wave 7)

**Total Tasks:** 15 | **Completed:** 0 | **Remaining:** 15

## Implementation Tasks

### Task 1: Transport — server error codes, LSN read-your-writes, sync endpoints

**Objective:** Handle Phase 4's error codes and LSN contract in the transport, and add typed endpoints for specs, notifications, team, admin and assignment.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/client/http-sync.ts`, `src/knowledge/client/lsn.ts`
- Modify: `src/knowledge/client/http-transport.ts`, `src/knowledge/client/http.ts`
- Test: `src/knowledge/client/http-sync.test.ts`, `src/knowledge/client/lsn.test.ts`, `src/knowledge/client/http-transport.test.ts`

**Key Decisions / Notes:**

- Parse error bodies with `ServerErrorBodySchema` (+ `writableNamespaces`); `HttpErrorCode` widens to `ServerErrorCode`.
- `WRITE_TIMEOUT` (503): retried like any 503 with the identical body (same uid); when retries are exhausted it is `transient` → outbox keeps the uid. `NOT_CAUGHT_UP`: at least one retry after backoff even with `retries: 0`, never marks the route down. `MODEL_NOT_READY`: transient, no immediate retry, does not mark the route down.
- LSN: capture `x-sentinal-lsn` (and a write body's `lsn`) per transport instance, keep the max (`compareLsn` on `X/Y` hex pairs); send `x-sentinal-min-lsn` on every project-scoped read (GET, search, session-context, timeline, metrics; not on `locate`/`meta`). A `NOT_CAUGHT_UP` inside search's 300 ms budget retries only if budget remains, else falls back to the cache like any timeout.
- `SyncEndpoints extends RouteTransport` (abstract) in `http-sync.ts`: `assign(pid, {namespace, displayName})`, `putSpec(pid, slug, snapshot)`, `postSpecEvents(pid, slug, events)`, `specMetrics(pid, slug)`, `listNotifications(pid, q)`, `listNamespaceNotifications(ns, q)`, `markNotificationsRead(ids)`, `share(pid, id, shared)`, `promote(pid, id)`, `maintain(pid, req)`, `adminNamespaces()`. `KnowledgeHttp extends SyncEndpoints`. `search`/`timeline` gain `author`.

**Definition of Done:**

- [x] 503 `WRITE_TIMEOUT` twice then 201 → one server row, both attempts carried the same uid
- [x] `NOT_CAUGHT_UP` once then 200 with `retries: 0` → success; a search and a session-context after a write send `x-sentinal-min-lsn` = the write's LSN
- [x] Each new endpoint round-trips against `makeApp()` and validates with the protocol schema

**Verify:** `bun test src/knowledge/client/http-sync.test.ts src/knowledge/client/lsn.test.ts src/knowledge/client/http-transport.test.ts src/knowledge/client/http.test.ts`

### Task 2: Sync tables, outbox binding, drain-time re-check, dead letters

**Objective:** Security carry-over: re-check every queued row's server identity, principal scope and project route at drain time; move mismatches to a dead-letter table and report them.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Create: `src/memory/migrations-v18.ts`, `src/knowledge/client/dead-letter.ts`
- Modify: `src/memory/migrations.ts`, `src/memory/types.ts` (`SCHEMA_VERSION` 18), `src/knowledge/client/outbox.ts`, `src/knowledge/client/drain.ts`, `src/knowledge/client/token.ts`, `src/knowledge/client/backend.ts`, `src/knowledge/client/backend-rows.ts`, `src/knowledge/client/index.ts`
- Test: `src/memory/migrations-v18.test.ts`, `src/knowledge/client/dead-letter.test.ts`, `src/knowledge/client/drain.test.ts`, `src/knowledge/client/outbox.test.ts`, `src/knowledge/client/token.test.ts`

**Key Decisions / Notes:**

- V18 (coordinator change to D2) in `memory.db`, plus `ensureOutboxSyncTables` for a separate outbox file. Tables: `knowledge_outbox_binding(outbox_id PK, url, scope, project_key, project_id, namespace)`, `knowledge_dead_letter(id PK, route, project_key, project_id, kind, uid, target_remote_id, payload, local_id, url, reason, queued_at, moved_at)`, `knowledge_spec_sync(scope, route, spec_key, project_id, slug, snapshot_hash, event_watermark, updated_at, PK(scope, spec_key))`, `knowledge_notification_mirror(scope, remote_id, local_id, read_pushed, PK(scope, remote_id))`. Called by `openOutbox` (outbox DB) and `createKnowledgeClient` (memory DB).
- Every `enqueueCreate|Patch|Delete` takes `binding: {url, scope, projectKey, projectId, namespace}`; merges keep the existing binding (a patch merged into a create keeps the create's).
- `token.ts`: `scopeIdentity(server, deps)` = bearer, or for `login` servers `"login:" + (store.identity ?? store.loginId)`; `serverHandle().scope` uses it, so handles, cache and bindings survive a refresh (Deviation 4).
- `checkBinding(row, binding, current)` → `ok | wait | {deadLetter: reason}` per Deviation 4; `current` = the route's `{url, scope}` (`serverHandle`) and `routeFor(binding.projectKey)` (memoized resolver; unresolvable now → `wait`).
- `drainOutbox` calls `deps.check(row)` before sending; dead-lettered rows are removed from `outbox` in one transaction with the insert, and reported through `deps.onDeadLetter(row, reason)` (one `knowledge-dead-letter` notification per project per pass). `DeadLetterStore`: `list`, `count`, `drop(id|all)`, `requeue(id, binding)`.
- `flushAll` result gains `deadLettered` (counted as unsent by the CLI).

**Definition of Done:**

- [x] Queued delete + url change → dead letter, fake fetch saw no DELETE
- [x] V18 on a fresh DB and on a `$TMPDIR` copy of a V17 DB: tables exist, existing rows unchanged, re-run is a no-op
- [x] Url change → dead letter; static-token rotation (same url) → patch, delete **and** create dead-lettered, none sent
- [x] Login identity change (different subject, or different tenant claim) → dead letter
- [x] Requeue re-binds to the current state and the drain re-checks it; patch/delete requeue without `--yes` refused; nothing is auto-deleted/auto-requeued; notification text has ids and counts only
- [x] Login refresh (same login identity, new access token) → queued delete sent, not dead-lettered; handles issued before the refresh still resolve
- [x] Project key now resolving to another server, project id or namespace → dead letter; unresolvable (network) → waits, not sent; unbound legacy row → dead letter
- [x] Dead-letter notification lands in the memory DB with the bound project key and shows once in the session digest
- [x] Same url + same token → sent; requeue re-binds and sends; separate outbox dir gets the tables too

**Verify:** `bun test src/knowledge/client/dead-letter.test.ts src/knowledge/client/drain.test.ts src/knowledge/client/outbox.test.ts src/knowledge/client/backend.test.ts`

### Task 3: Resolution `via` + assign + writable namespaces

**Objective:** Report how a project resolved, and assign a project to a server/namespace (association cached on success).
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/client/assign.ts`
- Modify: `src/knowledge/client/resolve.ts`, `src/knowledge/client/associations.ts` (if needed)
- Test: `src/knowledge/client/assign.test.ts`, `src/knowledge/client/resolve.test.ts`

**Key Decisions / Notes:**

- `Resolution.routed.via`: `"cache" | "locate" | "match" | "default" | "project-file"` (project-file when the project-local selection narrowed candidates); unresolved results keep `candidates` and gain `hits` (server → namespace) and the last known `writableNamespaces` per server (from `markUnassigned`).
- `assignProject({server, http, projectId, displayName, namespace, associations})` → `PUT /v1/projects/{pid}/assignment`; 201/200 `unchanged` → association set; 409 `PROJECT_ALREADY_ASSIGNED` → reports "already assigned elsewhere"; 404 → "not found or not writable" (no existence leak in the message). Network failure → error, no cache write.
- `writableNamespaces(server, http, known)` per Deviation 9 (admin list tried with `retries: 0`; 401/403/404 ignored).

**Definition of Done:**

- [x] `via` correct for cache, single locate hit, only covering server, only server, project-local selection
- [x] Assign 201 caches the association (file mode 0600); 409/404 produce the documented messages and no cache entry
- [x] Writable list for a non-admin = 409 namespaces ∪ default ∪ association

**Verify:** `bun test src/knowledge/client/assign.test.ts src/knowledge/client/resolve.test.ts`

### Task 4: Spec sync + `spec_metrics` fallback

**Objective:** Push spec snapshots and events of routed projects to the server; read server metrics when the local DB has none.
**Dependencies:** Task 1, Task 2
**Wave:** 3

**Files:**

- Create: `src/spec/sync-hooks.ts`, `src/knowledge/client/spec-sync.ts`, `src/knowledge/client/client-sync.ts` (sync orchestration: spec listener + debounce, notification interval, login refresh tick — keeps `index.ts` < 400)
- Modify: `src/spec/store-sync.ts`, `src/knowledge/client/index.ts`, `src/sidecar/spec-routes.ts` (Deviation 1)
- Test: `src/spec/sync-hooks.test.ts`, `src/knowledge/client/spec-sync.test.ts`, `src/knowledge/client/client-sync.test.ts`, `src/sidecar/spec-routes.test.ts`

**Key Decisions / Notes:**

- `sync-hooks.ts`: `onSpecSynced(fn) → unsubscribe`, `emitSpecSynced({projectPath, slug, key})` (never throws); `syncPlanCanonical` emits after a successful sync.
- `syncSpecs(deps, {projectKey?})`: for each routed project (`knowledge_sync_state` project paths, plus a just-emitted one, resolved via `routeFor`), each spec: snapshot (title, status, type, started/completed, tasks from `spec_tasks`), normalized with `normalizePaths`, `sha256(JSON)` vs `knowledge_spec_sync.snapshot_hash` → `PUT` on change; events `id > event_watermark` in batches of 100 → `POST …/events` with `eventUid` (Deviation 3), details shallow-path-normalized and capped at 16 KiB (`{truncated: true}`), watermark advanced per acknowledged batch. Slugs failing `SpecSlugSchema` are skipped. Failures: transient → stop for that route this pass; 404 (project unassigned on server: spec writes never assign) → skip silently until the project is assigned.
- The emitted path ensures `knowledge_sync_state` (same `INSERT OR IGNORE` as observation writes) so a project with specs but no observations still syncs.
- Client: listener registered in `start()` (debounced 500 ms, tracked), `syncSpecs` runs in each drain tick and in `flushAll` (`remaining` counts specs still dirty). New `specMetrics(projectKey, slug)` → server metrics or null.
- `/spec/metrics`: when the local answer has `spec: null` and `project` is given, ask `knowledgeClient(ctx)?.specMetrics(...)` (≤ 2 s); else unchanged.

**Definition of Done:**

- [x] `syncFromPlanFile` → server has snapshot; unchanged second sync sends nothing; changed status sends one PUT
- [x] Events posted once; replay after deleting the watermark → server reports duplicates, no copies
- [x] `/spec/metrics` with empty local DB returns server data; with local data, no network call
- [x] Sidecar `POST /spec/sync` of a plan in a routed project → the fake server receives `PUT /v1/projects/{pid}/specs/{slug}` within the debounce
- [x] `wc -l src/knowledge/client/index.ts` < 400

**Verify:** `bun test src/spec/sync-hooks.test.ts src/knowledge/client/spec-sync.test.ts src/sidecar/spec-routes.test.ts src/spec/`

### Task 5: Notification mirror for the session digest

**Objective:** Server notifications (project + namespace-global) reach the existing session-start digest once and are marked read on the server once shown.
**Dependencies:** Task 1, Task 2
**Wave:** 3

**Files:**

- Create: `src/knowledge/client/notify-sync.ts`
- Modify: `src/knowledge/client/index.ts`, `src/sidecar/session-routes.ts` (Deviation 1), `src/hooks/session-notifications.ts`
- Test: `src/knowledge/client/notify-sync.test.ts`, `src/sidecar/session-routes.test.ts`, `src/hooks/session-notifications.test.ts`

**Key Decisions / Notes:**

- `syncNotifications(core, route)`: (1) push read state: mirror rows whose local row is read and `read_pushed = 0` → `POST /v1/notifications/read`; (2) fetch unread project + namespace lists (limit 50), insert unseen ids into local `notifications` (`projectPath` = project key, `source: "knowledge-server"`, title/message/type from the server, `[from <author>]` suffix in the message) and record the mirror row. Memoized per project for 60 s; skipped when the route is down.
- Triggers: prefetch at boot, `POST /session` (bounded 1.5 s), every 5 min in the drain tick.
- `session-notifications.ts`: `knowledge-server` rows are project-scoped, so the existing filter already admits them; add a test proving it and keep the module `bun:sqlite`-free.

**Definition of Done:**

- [x] Two syncs insert one local row; marking it read then syncing sends one mark-read; the server list is then empty for that principal
- [x] `POST /session` with a slow server returns within 1.5 s + ε and the digest shows the row when the server answered
- [x] No route → no network call, `/session` unchanged

**Verify:** `bun test src/knowledge/client/notify-sync.test.ts src/sidecar/session-routes.test.ts src/hooks/session-notifications.test.ts`

### Task 6: Team features in the client

**Objective:** Visibility and shared on writes, author filter on reads, share/promote of handles, remote usage, shared memory in remote restore.
**Dependencies:** Task 1, Task 2
**Wave:** 3

**Files:**

- Create: `src/knowledge/client/backend-team.ts`
- Modify: `src/knowledge/client/backend.ts`, `src/knowledge/client/backend-read.ts`, `src/knowledge/client/payload.ts`, `src/knowledge/client/index.ts`
- Test: `src/knowledge/client/backend-team.test.ts`, `src/knowledge/client/backend.test.ts`, `src/knowledge/client/payload.test.ts`

**Key Decisions / Notes:**

- `addObservation(r, input, {visibility?, shared?})`: explicit visibility written to `observations.visibility` before the payload is built (so `visibilityFor` picks it); `shared` → payload `shared: true` for decision/discovery/pattern only.
- `search(r, q, {author})`, `timeline(anchor, depth, {author})` pass `author` to the server; results already carry `author`.
- `shareObservation(core, handle, {shared})`: pending handle → patch the queued create (`shared`, `visibility: team`); remote handle: private → `promote` (403 → "only the author can promote"), then `share`; local ids → `{local: true}` (caller uses the file channel only). `recordRemoteUse(core, handles)` per Deviation 7.
- Remote `/context`: append the file channel's `project-memory.json` entries whose titles are not already in the server text (server `core` = shared rows), under `### Shared project memory`.

**Definition of Done:**

- [x] `visibility: "private"` on a `decision` → server row private; `shared: true` → server `shared: true`
- [x] Share of a private handle by its author → team + shared; by another principal → refused message, nothing changed
- [x] `recordUse` search → one background GET with the remote ids; remote context includes a file-channel entry exactly once

**Verify:** `bun test src/knowledge/client/backend-team.test.ts src/knowledge/client/backend.test.ts src/knowledge/client/payload.test.ts`

### Task 7: Sidecar + MCP tools + `shared.ts` split

**Objective:** Expose the team features through the sidecar and the MCP tools; split `shared.ts`.
**Dependencies:** Task 6
**Wave:** 4

**Files:**

- Create: `src/memory/shared-gitignore.ts`, `src/memory/share-mcp-tools.ts`
- Modify: `src/memory/shared.ts`, `src/memory/write-mcp-tools.ts`, `src/memory/mcp-tools.ts`, `src/sidecar/memory-routes.ts`, `src/sidecar/client-routes-memory.ts` (Deviation 1)
- Test: `src/memory/shared.test.ts`, `src/memory/share-mcp-tools.test.ts`, `src/memory/mcp-tools.test.ts`, `src/sidecar/memory-routes-remote.test.ts`

**Key Decisions / Notes:**

- `shared.ts` keeps the file API and re-exports `ensureSentinalGitignore` (from `shared-gitignore.ts`) and `registerSharedTools` (from `share-mcp-tools.ts`), so no import path changes.
- `memory_save`: `visibility?: "team" | "private"` (describe: knowledge-server projects; stored locally otherwise). `memory_search` / `memory_timeline`: `author?`; an `Author` column appears when any row has an author; a local-only project with `author` gets the note (Deviation 5).
- `memory_share`: for each id, sidecar `POST /memory/share {id, shared: true}` (handles → server), then the file channel as today; text reports `server: shared|promoted+shared|refused|local`.
- `/observation` reads `visibility`/`shared`; `/memory/search|timeline` read `author`; `/memory/share` new.

**Definition of Done:**

- [x] `shared.ts` < 400 lines; existing shared/gitignore tests pass unchanged
- [x] MCP schemas expose the new fields; local-mode outputs byte-identical when they are not used
- [x] Sidecar remote test: share/promote and author filter reach the fake server

**Verify:** `bun test src/memory/ src/sidecar/memory-routes-remote.test.ts src/sidecar/memory-routes.test.ts`

### Task 8: Remote `memory_maintain` + per-route stats

**Objective:** Decay/prune/stats of routed projects through the server admin endpoint.
**Dependencies:** Task 1
**Wave:** 4

**Files:**

- Create: `src/knowledge/client/admin.ts`
- Modify: `src/memory/maintain-mcp-tools.ts` (Deviation 1)
- Test: `src/knowledge/client/admin.test.ts`, `src/memory/maintain-mcp-tools.test.ts`

**Key Decisions / Notes:**

- `remoteMaintain({db, env, action, threshold, dryRun, fetch?})`: `db` is the scoped direct `MemoryStore` that `memory_maintain` already opens per call in sidecar mode (`store: null`), so the routed-project list exists in production too; builds clients from config (no sidecar), one `POST /v1/projects/{pid}/admin/maintain` per routed project (distinct `knowledge_sync_state` rows); 403/404 → "requires knowledge:admin on <route>"; network → "unreachable". Returns per-route/per-project lines.
- `memory_maintain`: local rows behave as today (routed rows still excluded); the server note is replaced by the remote results; `stats` appends per-route stats (`/stats` for read principals, admin `stats` when permitted).

**Definition of Done:**

- [x] Admin principal: decay/prune/stats results per project; non-admin: the knowledge:admin message; local mode: output unchanged
- [x] Tool registered with `{client, store: null}` (production shape) sends `POST …/admin/maintain`

**Verify:** `bun test src/knowledge/client/admin.test.ts src/memory/maintain-mcp-tools.test.ts`

### Task 9: `knowledge login` / `logout` + token refresh

**Objective:** OAuth 2.0 device flow per route, token store 0600, background refresh.
**Dependencies:** None
**Wave:** 4

**Files:**

- Create: `src/knowledge/client/login-config.ts`, `src/knowledge/client/login.ts`, `src/knowledge/client/login-refresh.ts`, `src/cli/commands/knowledge/login.ts`
- Modify: `src/knowledge/client/index.ts` (refresh in `start()`/drain tick)
- Test: `src/knowledge/client/login.test.ts`, `src/knowledge/client/login-refresh.test.ts`, `src/cli/commands/knowledge/login.test.ts`

**Key Decisions / Notes:**

- Deviation 8. `deviceLogin({server, oidc, fetch, now, sleep, print})` → writes `loginStorePath(home, name)` atomically (tmp + rename, 0600, dir 0700) `{accessToken, expiresAt, refreshToken?, tokenEndpoint, clientId, issuer}`. Prints only the verification URI and user code.
- `refreshLogins({config, home, fetch, now})`: for `login` servers whose token expires within 5 min and has a refresh token → `grant_type=refresh_token`. Concurrency (sidecar tick vs CLI): re-read the store just before the request and skip if `expiresAt` already moved; write via tmp + rename; an `invalid_grant` after a concurrent rotation re-reads once and keeps the newer file. `identity`/`loginId` carry over unchanged. Failure leaves the file (it expires naturally; `bearerFor` then reports "not logged in").
- `logout [--route]`: deletes the store file(s); best-effort RFC 7009 revocation when the discovery document has `revocation_endpoint`.
- `--route` defaults to the only `login` server; several → error listing them.

**Definition of Done:**

- [x] Fake IdP: pending → slow_down → success writes the store (mode 0600) and `bearerFor` returns the token
- [x] `expired_token` / `access_denied` → exit 1 with a message containing no secret
- [x] Refresh near expiry rewrites the store keeping `identity`/`loginId`; two concurrent refreshes leave one valid store; logout removes it

**Verify:** `bun test src/knowledge/client/login.test.ts src/knowledge/client/login-refresh.test.ts src/cli/commands/knowledge/login.test.ts`

### Task 10: `knowledge servers|assign|status|flush|promote|dead-letters` + CLI registration

**Objective:** The operator-facing client CLI.
**Dependencies:** Task 2, Task 3, Task 4, Task 5, Task 6, Task 9
**Wave:** 5

**Files:**

- Create: `src/cli/commands/knowledge.ts`, `src/cli/commands/knowledge/context.ts` (open store + client for the CLI), `src/cli/commands/knowledge/prompt.ts`, `src/cli/commands/knowledge/servers.ts`, `src/cli/commands/knowledge/assign.ts`, `src/cli/commands/knowledge/status.ts`, `src/cli/commands/knowledge/flush.ts`, `src/cli/commands/knowledge/promote.ts`, `src/cli/commands/knowledge/dead-letters.ts`
- Modify: `src/cli/index.ts`
- Test: one `*.test.ts` per command module

**Key Decisions / Notes:**

- Every command is `runX(deps) → {lines, exitCode}`; commander only prints. `context.ts` opens `MemoryStore` at `getDbPath()` (or `--db` for tests), builds `createKnowledgeClient` with `launchProject = canonicalProjectKey(cwd)`, refreshes logins first.
- `servers`: each server (name, url, credential **kind**, match, defaultNamespace, discover) + the current project's resolution (`server/namespace via <how>` or `local (<reason>)`).
- `assign`: flags → assign directly; none → discover; one hit → associate; else prompt (servers, then namespaces per Deviation 9).
- `status`: per route: url, reachable/protocol (meta), auth (locate of the project id: ok / unauthorized), namespace, project id, outbox depth (by route), dead letters.
- `flush [--timeout=30s]`: `flushAll` (sweep + specs + drain); prints `sent N, unsent M (dead letters D)`; exit 1 when `M + D > 0`.
- `promote <id> [--shared]`: handle from `knowledge_handles` → `shareObservation`; a local id → "not on a knowledge server".
- `dead-letters [--requeue <id>|--drop <id>|--all]`.

**Definition of Done:**

- [x] `sentinal knowledge --help` lists all subcommands; `bun run build:cli` succeeds
- [x] flush exits 1 with the count when the fake server is down, 0 after it is back
- [x] assign prompt path tested with an injected `ask`

**Verify:** `bun test src/cli/commands/knowledge/ src/cli/commands/knowledge.test.ts`

### Task 11: `knowledge push` (D8 + backfill)

**Objective:** Import local never-remote observations (and specs) of every local project, mapped to portable ids, idempotently.
**Dependencies:** Task 10
**Wave:** 6

**Files:**

- Create: `src/knowledge/client/push.ts`, `src/cli/commands/knowledge/push.ts`
- Test: `src/knowledge/client/push.test.ts`, `src/cli/commands/knowledge/push.test.ts`

**Key Decisions / Notes:**

- `planPush`: distinct `observations.project_path` with `remote_id IS NULL` rows; `--map key=<pid|origin>` (origin → `portableIdFromOrigin(normalizeRemoteUrl(origin))`), else `portableIdForProjectKey` (missing checkout / `pidl_` → **unmappable**, reported). Then resolution (discovery); `--server/--namespace` force; ambiguous → prompt, or with `--non-interactive` → **unresolved**, skipped.
- Execute: assign when needed (`assignProject`), `knowledge_sync_state` row ensured (watermark untouched if present), each row: `ensureObservationUid`, skip when `outbox.hasCreate`, enqueue create with `toCreatePayload` (visibility defaults + D11 paths) and binding; specs of the project via `syncSpecs`; then drain until done or `--timeout`. `--dry-run`: no uid writes, no enqueue, counts only.
- Summary per project: key, project id, server, namespace, sent, skipped (already remote / queued), unsent; totals; exit 1 if anything unsent or unresolved.

**Definition of Done:**

- [x] Rows written before routing (below the watermark) are pushed; a second push sends nothing new (server `replayed`/no new rows)
- [x] Unmappable and unresolved projects reported, not sent; `--dry-run` changes nothing in the DB
- [x] Pushed content has no absolute home paths; auto-captured error/fix private

**Verify:** `bun test src/knowledge/client/push.test.ts src/cli/commands/knowledge/push.test.ts`

### Task 12: `project id` + `doctor` knowledge checks

**Objective:** Show resolution in `project id`; add doctor knowledge + embedder checks.
**Dependencies:** Task 3, Task 10
**Wave:** 6

**Files:**

- Create: `src/cli/commands/doctor-knowledge.ts`
- Modify: `src/cli/commands/project-id.ts`, `src/cli/commands/doctor.ts`
- Test: `src/cli/commands/doctor-knowledge.test.ts`, `src/cli/commands/project-id.test.ts`, `src/cli/commands/doctor.test.ts`

**Key Decisions / Notes:**

- `project id`: adds `Knowledge:` row (`<server>/<namespace> (via …)`, `local (no server configured)`, `unresolved (candidates …)`); JSON gains `knowledge`. `--no-resolve` skips network.
- `knowledgeDoctorLines(deps)`: no config → one "knowledge: local mode" line. Else per route: meta reachability + protocol (incompatible → exit 1), model key vs local `CURRENT_VECTOR_MODEL` (warn on mismatch: server results still work, local fallback vectors differ), auth (locate 401/403), current project resolution, non-portable/fork-ambiguous id warning, outbox depth and dead letters (ephemeral-risk warning).
- Embedder (Phase 10 carry-over): `nativeDepsStatus({includeV3: true}).transformersV3 === false` → warning "vector search falls back to FTS only"; `vectorCoverage` / `formatCoverage` lines (re-embed progress) when the memory DB exists, opened read-only via `MemoryStore`.

**Definition of Done:**

- [x] Doctor with a fake server: reachable/auth/route lines; protocol 2 → exit 1; non-portable id → warning
- [x] v3 unavailable → warning; coverage lines printed from a temp DB

**Verify:** `bun test src/cli/commands/doctor-knowledge.test.ts src/cli/commands/doctor.test.ts src/cli/commands/project-id.test.ts`

### Task 13: SIGTERM flush in the sidecar CLI

**Objective:** Phase 5 carry-over: bounded outbox flush on SIGTERM/SIGINT.
**Dependencies:** None
**Wave:** 5

**Files:**

- Modify: `src/cli/commands/sidecar.ts` (Deviation 1)
- Test: `src/cli/commands/sidecar-shutdown.test.ts`

**Key Decisions / Notes:**

- Extract `signalShutdown(result, deps)` (exported, testable): `await flushBeforeStop(ctx, () => stopSidecar(...), SHUTDOWN_FLUSH_MS)`, then exit; a second signal during the flush exits immediately; total bound 5 s + ε.

**Definition of Done:**

- [x] A queued row is sent when the handler runs with the fake server up; with it down the handler returns within the bound and the row stays queued

**Verify:** `bun test src/cli/commands/sidecar-shutdown.test.ts`

### Task 14: Shipped prose

**Objective:** Document the changed payloads (schema-prose drift).
**Dependencies:** Task 7
**Wave:** 7

**Files:**

- Modify: `targets/claude-code/rules/sentinal-memory.md`, `targets/opencode/rules/sentinal-memory.md`, `targets/claude-code/rules/team-sharing.md`, `targets/opencode/rules/team-sharing.md`, `targets/claude-code/rules/mcp-servers.md`, `targets/opencode/rules/mcp-servers.md`
- Test: `src/cli/target-parity.test.ts` (existing), `src/memory/prose-payloads.test.ts` (new: every documented `memory_save`/`memory_search`/`memory_timeline`/`memory_share` field exists in the zod schema, parsed from the tools' registered shapes, not grepped from source)

**Key Decisions / Notes:**

- `visibility`, `author`, server shared flag, `sentinal knowledge` commands; identical text in both targets; no example payload with a field the schema lacks.

**Definition of Done:**

- [x] Parity test passes with baselines unchanged; prose-payload test passes

**Verify:** `bun test src/cli/target-parity.test.ts src/memory/prose-payloads.test.ts`

### Task 15: Client E2E proof + invariance

**Objective:** Prove the whole sync story across two homes and that local mode is unchanged.
**Dependencies:** Tasks 1–14
**Wave:** 7

**Files:**

- Create: `src/knowledge/client/sync-e2e.test.ts`
- Modify: `src/knowledge/client/local-mode.test.ts` (new routes: `/memory/share`, `/spec/metrics`, `/session`)

**Key Decisions / Notes:**

- Real `Bun.serve` around `makeApp()`; homes A and B (different `SENTINAL_HOME`, different workspace paths, same origin): A syncs a plan → B's `/spec/metrics` (empty DB) shows it; a server notification → B's digest once; A's pre-routing rows → `push` → visible to B's search; A's queued delete + repointed url → dead letter, server row intact.
- Local mode: zero fetch calls across the new routes.

**Definition of Done:**

- [x] E2E green; local-mode zero-call test green; full `bun test` green; `bun run typecheck`, `typecheck:plugin`, `lint`, `format:check` clean

**Verify:** `bun test src/knowledge/client/ && bun test`

## Verification (2026-12-18)

- Full `bun test`: 6412 pass / 65 skip / 0 fail; the 65 skips are the Postgres server suites, which pass against a throwaway pgvector container (`src/knowledge`: 901 pass, 0 skip). `typecheck`, `typecheck:plugin`, `lint`, `format:check`, `build:cli` clean; `target-parity` + `prose-payloads` green with baselines unchanged. No changed production file exceeds 400 lines.
- Code review (`.spec-review.json`): 0 must_fix, 1 should_fix, 3 suggestions — all addressed:
  - should_fix: discovery endpoints on a host other than the configured issuer's are now **refused** (login.ts `discover`), so a token never reaches another host. Known limitation: identity providers whose token/device endpoints live on a separate host (e.g. Google) cannot be used for `knowledge login` until an explicit allow-list is added (follow-up).
  - a malformed `oidc.issuer` is a `LoginError`, not a `TypeError`;
  - the `POST /session` mirror that misses its 1.5 s bound keeps running and surfaces in the next session's digest (documented in `session-routes.ts`);
  - every Definition of Done checkbox ticked.
- Additional implementation decisions made during Tasks 10–15: `knowledge promote` without `--shared` is promote-only (`share(id, {promoteOnly})`); `knowledge assign` treats a route via auto-assign (namespace still null) as not yet assigned; `knowledge push --map` accepts only a `pid1_` id or a network remote (`host.tld/path`); `project id` resolves on an in-memory store (never opens the memory DB); doctor counts a 401/403 on `/v1/meta` or `locate` as a problem (exit 1) and an unreachable server as a warning.
