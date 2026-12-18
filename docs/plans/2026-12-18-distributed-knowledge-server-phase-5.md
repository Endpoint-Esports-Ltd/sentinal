# Client Remote Backend

Created: 2026-12-18
Status: VERIFIED
Approved: Yes
Iterations: 1
Worktree: No
Type: Feature
Parent: 2026-12-18-distributed-knowledge-server
Wave: 3

## Summary

**Goal:** Make the local sidecar remote-primary for any project that resolves to a knowledge server and namespace (D2, D4, D9, D10, D11 of the master plan), while every memory consumer keeps calling the sidecar unchanged and a Sentinal with no configured server behaves exactly as today.

**Architecture:** A new client library `src/knowledge/client/` holds the config loader (D10 server list, project-local selection rule, visibility defaults), token sources, a typed `/v1` HTTP client (one per route), project resolution with discovery (`POST /v1/locate`) and a TTL association cache, payload preparation (D11 path normalization + visibility), an outbox (write-through, queue on failure, drainer, direct-store sweep, `flushAll`), a read cache, and `RemoteKnowledgeBackend`. The sidecar gets one new module, `src/sidecar/knowledge-context.ts`, that attaches the client to the sidecar context, and `memory-routes.ts` asks it first: a routed project goes remote, anything else takes today's local path byte-for-byte. Local SQLite migration V17 adds the outbox and cache tables and three nullable observation columns.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, zod 4 (existing protocol schemas in `src/knowledge/protocol/`), `fetch` (Bun keep-alive + gzip), Phase 1 `portable-id`, Phase 9 `normalizePaths`, Phase 2 in-memory app fixture as the fake server.

## Scope

### In Scope

- D10 resolution and discovery, the association cache, the project-local `.sentinal/knowledge.json` rule, the launch-project-only `SENTINAL_PROJECT_ID` rule, unresolved/`PROJECT_UNASSIGNED` notifications.
- Typed `/v1` client: bearer from `token` / `tokenEnv` / `tokenFile` / `login` store, timeouts, retry with jitter, `/v1/meta` compatibility check, one instance per route, `Authorization` never logged.
- `RemoteKnowledgeBackend` behind the sidecar memory routes `/observation`, `/context`, `/memory/search|timeline|get|update|delete|stats`.
- D11 before send: `normalizePaths` on title/content/filePaths, visibility defaults (auto-captured `error`/`fix` private, rest team; per user and per server), `author` shown on remote results.
- V17: `outbox`, `knowledge_sync_state`, `knowledge_cache`, `remote_observations`; `observations.visibility`, `observations.remote_id`, `observations.uid`.
- Write-through writes, outbox on failure, drainer (reconnect, interval, session end bounded flush, shutdown bounded flush), `SENTINAL_KNOWLEDGE_OUTBOX_DIR`, `flushAll({timeout}) → {sent, remaining}` with the direct-store sweep first.
- Speed: boot prefetch of the launch project's session context, SWR + ETag for context, 300 ms network-first search with cache fallback, read-your-writes merge of pending outbox writes, lazy full text (`memory_get`).
- Thin client: no boot model load when a server is configured; the model loads lazily only for a non-routed project.
- `memory_maintain` and the related-search fan-out in remote mode.
- Carry-over (Phase 10): usage is recorded for session restore (`/context`) and for hook callers of `/memory/search`.
- Proof that local mode is unchanged: no network call, boot model load still happens, suite unchanged.

### Out of Scope

- The `sentinal knowledge` CLI (`flush`, `login`, `push`, `assign`, `status`), the doctor warning, spec/notification/shared-memory sync — Phase 6. Phase 5 only exports `flushAll` and defines the login-store path contract Phase 6 writes to.
- Migrating pre-existing local observations (`knowledge push`, D8) — Phase 6. The sweep only enqueues rows written after a project was first associated (watermark).
- Server endpoints (Phase 4): admin decay/prune, a usage endpoint for search hits, the related fan-out endpoint. See Deviations.
- Interactive server/namespace questions — Phase 6's CLI. `resolveProject({interactive: true})` only returns the candidates.

## Deviations (need coordinator approval)

1. **Files outside the ownership list (wiring only, a few lines each):** `src/sidecar/server.ts` (attach the knowledge context; skip the boot vector init when a server is configured), `src/sidecar/shutdown.ts` (bounded flush before `store.close()`), `src/sidecar/session-routes.ts` (bounded synchronous flush on `/session/:id/end`). All logic lives in the new `src/sidecar/knowledge-context.ts`.
2. **Usage from hook callers (carry-over):** the route honours a new optional `recordUse: true` on `/memory/search`; the callers that set it are `src/hooks/pre-edit-guide.ts`, `src/hooks/instructions-loaded.ts`, `src/opencode/engine/helpers.ts` (one property each) plus the optional field on `memorySearch` in `src/sidecar/client-routes-memory.ts`. Old sidecars ignore the field. Session restore (`/context`) records usage of the ids it renders (`#<id> [type]` lines, the `renderContextIndex` contract) in the route itself. Remote usage for search hits and restored items needs a server usage endpoint (Phase 4 owns the server): Phase 5 records them locally only, and the remote half is a carry-over to Phase 6 (with Phase 4's endpoint).
3. **Remote `memory_maintain`:** Phase 4's admin decay/prune endpoint does not exist yet. In remote mode `stats` reports per-route `/v1/projects/{id}/stats` for the launch project plus local stats; `decay`/`prune` run only on rows of local-only projects (routed projects' rows are cache) and say that server-side maintenance needs `knowledge:admin` on the server. The actual remote admin call is a carry-over to Phase 6.
4. **"Direct-store fallbacks write local rows with a uid":** `src/memory/store-observations.ts` is at 400 lines and not owned, so the uid is assigned by the sweep (`UPDATE … SET uid = ? WHERE id = ? AND uid IS NULL`) before enqueue. Idempotency is unchanged: the uid is persisted before the first send.
5. **Outbox location:** with `SENTINAL_KNOWLEDGE_OUTBOX_DIR` set, the outbox table lives in `<dir>/outbox.db` (same DDL, created on open); otherwise in `memory.db` (V17).
6. **Ids handed to callers are handles, not raw remote ids (plan-review must-fix 1).** `/memory/get|update|delete` receive a bare id with no project, and local ids, ids from several servers and pending local rows would share one number space, so `memory_delete(N)` could delete a teammate's row N on the server. For a routed project every id the sidecar returns is a **handle** ≥ `HANDLE_BASE = 2^40` from a V17 `knowledge_handles` table mapping it to `(route, projectId, remoteId | null, uid | null, localId | null)`. A pending local write gets its handle at write time, and the same handle gains its `remoteId` when the create is sent, so a handle never changes meaning. Ids below `HANDLE_BASE` are local ids, exactly as today. The remote id is still shown to the user (`remote #<id>` in rendered results and in the `remoteId` field). An unknown handle is refused (`unknown id`), never guessed.

## Approval (coordinator, 2026-12-18)

Approved with conditions; all six deviations accepted.

- D1: wiring edits only. Every flush is time-bounded, never blocks or fails shutdown or session end, and logs what stays queued.
- D2: the hook edits are approved. Both OpenCode adapters pick the flag up through `src/opencode/engine/helpers.ts`.
- D3: local maintenance never deletes or decays routed rows. The remote call carries over to Phase 6.
- D5: the outbox defaults to the local Sentinal home (the V17 table in `memory.db`); the env var only overrides it. An outbox write is committed (WAL) before the caller gets its answer.
- D6: handles are persisted in `knowledge_handles`, stable across restarts, never collide with local ids (tested), and stay below 2^53. A handle is only a lookup; the server still authorizes every get, update and delete.
- (a) The read cache, `remote_observations` and handles are scoped by `(server url, principal)`. The client cannot see its tenant or subject, so the principal is a SHA-256 of the bearer token: scope = `sha256(url + "\n" + bearer)` (first 32 hex). Switching token or server never surfaces another principal's cached rows. Tested. The outbox is keyed by server name, so queued writes still drain after a token rotation.
- (b) Tokens never come from a project-local file. Every file the client writes (the association cache) is created with mode 0600.
- (c) With no server configured: zero network calls, and responses byte-identical to today's, including restore output and search results.
- (d) Any new protocol file is prefixed `client*`, `locate*` or `sync*`.
- (e) V17 is tested only on DBs opened by explicit temp path.

## Design Rules (from plan review)

- **Outbox rules (must-fix 2).** Each row has `kind` (`create`/`patch`/`delete`), the target `uid` (nullable) and `target_remote_id` (nullable); at least one is set. Unique: one `create` per `(route, uid)`; one `patch` and one `delete` per target.
  - Patch while the target's `create` is queued → the patch fields are merged into the queued create payload (no patch row).
  - Patch with a patch already queued → fields merged into that row (later value wins per field).
  - Delete while the `create` is queued → the create and any patch are removed; nothing is sent.
  - Delete otherwise → queued patches of the target are dropped and one delete is queued.
  - At drain, a patch/delete that has only a `uid` resolves its `remoteId` through `knowledge_handles`; still unknown (create not sent yet) → waits.
- **uid assignment is race-free (should-fix).** A write generates a UUIDv7, inserts locally, then immediately runs `UPDATE observations SET uid = ? WHERE id = ? AND uid IS NULL` and **re-reads** the stored uid, which is the one used for the send. The sweep (possibly another process, e.g. Phase 6's CLI) does the same conditional update + re-read, so both always send the same uid.
- **Separate outbox file (should-fix).** The sweep selects candidates by SQL on `observations` (`id > watermark AND remote_id IS NULL`) and filters `outbox.hasCreate(route, uid)` in code, which works for either outbox location.
- **Server `deduped` (should-fix).** When the server answers `deduped`, the returned id may be someone else's row. The handle records `shared: 1`; deleting it deletes the local row only and never sends a remote `DELETE`; an update of it is sent only as the server allows (its authorization decides).
- **Project-local config (should-fix).** A server with no `match` never honours a project-local `.sentinal/knowledge.json`. The env passed to `portableProjectId` for a non-launch project removes **only** `SENTINAL_PROJECT_ID`; `SENTINAL_KNOWLEDGE_CONFIG`, `SENTINAL_HOME` and `SENTINAL_TRUST_PROJECT_ID_FILE` are kept.
- **Local-mode invariance is exact except for listed, intentional differences (should-fix):** (a) V17 tables and NULL columns exist; (b) `/context` records usage of the ids it renders; (c) `/memory/search` records usage when `recordUse: true` is sent. The invariance test asserts responses are otherwise byte-identical to a run with the knowledge module absent and that no network call is made.
- **Discovery privacy (suggestion).** Server entries accept `discover: false`: locate is then sent to that server only for projects its `match` covers. Default `true` (D10).
- **`SENTINAL_KNOWLEDGE_MODE` (suggestion).** `local` disables every server; `auto` (default) uses the configured servers; `remote` behaves like `auto` but a missing or invalid server configuration raises one `knowledge-config` warning notification instead of silently staying local.

## Context for Implementer

- **Patterns to follow:**
  - Sidecar route shape: `src/sidecar/memory-routes.ts` (`handleMemoryRoute` returns `Response | null`, `ok()`/`fail()` from `src/sidecar/response.ts`).
  - Migrations: `src/memory/migrations-v15.ts` (small, guarded, records its own version), runner `src/memory/migrations.ts` `STEPS` table; helpers `hasColumn`/`hasSqliteObject` in `src/memory/migration-helpers.ts`.
  - Fake server: `src/knowledge/server/testing/app-fixture.ts` `makeApp()` gives `app.fetch` over in-memory storage with principals selected by `Authorization: Bearer <name>` (`alice`, `bob`, `reader`, `grants`, …). Inject it as the client's `fetch` (no sockets needed); for a real-socket test wrap it in `Bun.serve({port: 0})`.
  - Protocol: `src/knowledge/protocol/` (`ObservationCreateSchema`, `SearchResponseSchema`, `ContextResponseSchema`, `LocateResponseSchema`, `MetaResponseSchema`, `ErrorBodySchema`, `newUuidV7`). Wave-3 rule: NEW files only, prefixed `client-*`; never edit `index.ts` or existing files.
  - Portable id: `portableProjectId(dir, {env})` (`src/project/portable-id.ts:253`); pass an env without `SENTINAL_PROJECT_ID` for any project that is not the launch project. `matchOriginGlob` (`src/project/origin-glob.ts:45`).
  - Path normalization: `normalizePaths(text, {repoRoots, home})` (`src/retrieval/paths.ts:76`).
  - Redaction: `redactSecrets` from `src/knowledge/auth/index.js`.
- **Conventions:** every module < 400 lines; every new file has a `*.test.ts`; injected `fetch`, `now`, `env`, `homedir`, `random` for determinism; nothing throws out of a sidecar route (errors fall back to the local path).
- **Key files:** `src/sidecar/server.ts:77` (`SidecarContext`), `src/sidecar/shutdown.ts:228` (`stopSidecar`), `src/sidecar/session-routes.ts:97` (session end), `src/sidecar/vector-init.ts:165` (`startBackgroundVectorInit`), `src/memory/restore.ts` (local restore, reused unchanged), `src/memory/restore-git.ts` (`gitRestoreInputsAsync` → branch/changed files for remote session context).
- **Gotchas:**
  - Remote ids and local ids would share the number space in sidecar responses: routed results carry **handles** (≥ 2^40, `knowledge_handles`, Deviation 6). Ids below 2^40 are local; a handle not in the table is refused.
  - Local `citations[].lines` is `{start, end}`; the wire is a `[start, end]` tuple.
  - Protocol limits: title ≤ 500, content ≤ 100 000, metadata ≤ 16 KiB, ≤ 200 file paths/tags — truncate before send, never fail a write on size.
  - A `pidl_` (path) id is never sent: such a project is local-only with one warning notification.
  - Usage counters do not bump the server's generation; nothing in this phase changes that.
- **Domain context:** "route" = one configured server entry (name, url, credential). "association" = projectId → (route, namespace), cached on disk with a TTL. "routed project" = a project key whose resolution returned a route; everything else is local.

## Runtime Environment

- Fake server for tests: in-process `makeApp()`; no Postgres needed. Optional Postgres integration (`SENTINAL_TEST_PG_URL`, pgvector container) reuses Phase 2's `pg-harness.ts` and skips with a reason when unset.
- Tests set `SENTINAL_HOME` to a temp dir and open DBs by explicit path. Never `~/.sentinal/memory.db`.

## Assumptions

- The sidecar response envelope and the `SearchResult` shape (`src/memory/types.ts:122`) are what the MCP tools render; remote index rows map to it with `snippet: ""`, `estimatedTokens` from the title, plus `author`/`visibility`. — Tasks 7, 8.
- `makeApp().app.fetch` behaves like the real server for the routes used (locate, meta, observations, search, session-context with ETag, timeline, stats). — Tasks 3, 4, 7, 10.
- `addObservation` does not embed while the vector store is not initialized (`service.ts` guards on `vectorStore?.isAvailable()`), so a routed write without the model is FTS-only. — Tasks 7, 8.
- Rendered context lines start with `#<id> [type]` (`src/retrieval/session-context.ts:68`). — Task 8.

## Testing Strategy

- **Unit:** every module with injected fetch/time/env; the fake server for HTTP behaviour; failure injection (timeouts, 5xx, 409 `PROJECT_UNASSIGNED`, 401) via a wrapping fetch.
- **Integration:** a sidecar (`startSidecar({httpOnly, port:0, store, enableVectorSearch:false})` with an injected knowledge config whose fetch is the fake app) driven through `SidecarClient` routes: write → remote row with `author`, offline write → outbox → drain on reconnect, search remote and offline fallback, context ETag 304, `/memory/get` of remote ids.
- **Local-mode invariance:** no config → a fetch spy records zero calls across every memory route, the boot vector init still starts, V17 leaves existing rows/values untouched; the existing memory/sidecar suites pass unchanged.
- **Migration:** V17 on a copy of a V16 DB fixture opened by explicit path; idempotent re-run; nullable columns default NULL.
- **Optional Postgres:** one opt-in test runs the client against the real server over `pg-harness` (skips without `SENTINAL_TEST_PG_URL`).

## Risks and Mitigations

| Risk | Likelihood | Impact | Mitigation |
| ---- | ---------- | ------ | ---------- |
| A remote outage slows hooks | Medium | High | 300 ms search timeout, cached context served first (SWR), writes are local-first then async send; circuit: after a failure the route is "down" for a backoff window and requests skip the network |
| Ephemeral job ends with unsent writes | Medium | High | write-through, bounded flush on session end and shutdown, `flushAll` for Phase 6's `knowledge flush` |
| Cloned repo redirects memory or borrows a credential | Low | High | project-local file may only name a server, `url`/`token*`/`login` → hard error, honoured only when that server's `match` covers the repo |
| Remote/local id collision in `/memory/get|update|delete` deletes a teammate's row | High without handles | High | handles ≥ 2^40 (Deviation 6); unknown handle refused; `deduped` handles never send a remote delete |
| Local mode regresses | Low | High | dedicated invariance tests + unchanged existing suites; the remote branch is entered only when `routeFor()` returns a route |

## Pre-Mortem

1. **The remote branch silently never runs in production** (Task 8) because the sidecar context is built before config is read, or `store` paths differ. → Trigger: the sidecar integration test that writes through `SidecarClient` sees no row in the fake server.
2. **Read-your-writes duplicates**: a write that was sent and also appears in remote results shows twice. → Trigger: integration test "write then search" returns the title twice.
3. **The sweep re-sends routed writes the sidecar already sent** (Task 5) because the write path sets `remote_id` after the sweep reads the row. → Trigger: the outbox test asserting one `created` + zero extra server rows after `flushAll` fails or the server reports `replayed` for every row.

## Execution Waves

**Wave 1** — foundations (parallel): Task 1 (V17), Task 2 (config + tokens), Task 3 (HTTP client). Disjoint files; Task 3 only needs protocol types.
**Wave 2** — client logic (parallel): Task 4 (resolution), Task 5 (outbox), Task 6 (payload). 4 needs 2+3, 5 needs 1+3, 6 needs 2; disjoint files.
**Wave 3** — Task 7 (cache + backend): needs 4, 5, 6.
**Wave 4** — integration (parallel): Task 8 (sidecar), Task 9 (maintain + related search). Disjoint files.
**Wave 5** — Task 10 (invariance + integration proof) and Task 11 (hook callers' `recordUse`), disjoint files.

## Goal Verification

### Truths

1. `src/memory/migrations.ts` contains `[17,` and `src/memory/migrations-v17.ts` creates `outbox`, `knowledge_sync_state`, `knowledge_cache`, `remote_observations`, `knowledge_handles` and adds `visibility`, `remote_id`, `uid` (grep).
2. With no `knowledge.json` and no `SENTINAL_KNOWLEDGE_URL`, `bun test src/knowledge/client/local-mode.test.ts` passes: zero fetch calls across all memory routes and the boot vector init starts.
3. `src/knowledge/client/resolve.ts` exports `resolveProject` and calls `/v1/locate` (grep `"/v1/locate"`).
4. A project-local `.sentinal/knowledge.json` containing `url` makes `loadClientConfig` return an error (test in `config.test.ts`).
5. `flushAll` is exported from `src/knowledge/client/index.ts` and returns `{ sent, remaining }` (grep + test).
6. Sidecar integration test: `POST /observation` for a routed project creates a row on the fake server whose `title` has no absolute home path and whose `author` is the principal; with the server down it lands in `outbox` and is sent on the next drain.
7. `src/sidecar/memory-routes.ts` calls the knowledge context before the local path (grep `knowledgeFor(`).

### Artifacts

| Artifact | Provides | Exports |
| -------- | -------- | ------- |
| `src/memory/migrations-v17.ts` | V17 schema | `migrateV17`, `ensureOutboxTable` |
| `src/knowledge/protocol/client-config.ts` | zod schema for `knowledge.json` | `KnowledgeConfigSchema`, `ProjectKnowledgeFileSchema` |
| `src/knowledge/client/config.ts` | config loading + validation | `loadClientConfig` |
| `src/knowledge/client/token.ts` | bearer sources + login-store path | `bearerFor`, `loginStorePath` |
| `src/knowledge/client/http.ts` | typed `/v1` client | `KnowledgeHttp`, `KnowledgeHttpError`, `httpFor` |
| `src/knowledge/client/associations.ts` | TTL association cache | `AssociationCache` |
| `src/knowledge/client/resolve.ts` | D10 resolution | `resolveProject`, `createResolver` |
| `src/knowledge/client/payload.ts` | D11 send preparation | `toCreatePayload`, `visibilityFor` |
| `src/knowledge/client/outbox.ts` | outbox store | `OutboxStore`, `openOutbox` |
| `src/knowledge/client/drain.ts` | drainer + sweep | `drainOutbox`, `sweepUnsynced` |
| `src/knowledge/client/cache.ts` | read cache | `ReadCache` |
| `src/knowledge/client/backend.ts` | remote memory backend | `RemoteKnowledgeBackend` |
| `src/knowledge/client/index.ts` | facade | `createKnowledgeClient`, `flushAll` |
| `src/sidecar/knowledge-context.ts` | sidecar wiring | `attachKnowledge`, `knowledgeFor`, `flushOnSessionEnd`, `flushOnShutdown` |

### Key Links

| From | To | Via | Pattern |
| ---- | -- | --- | ------- |
| `src/sidecar/memory-routes.ts` | `src/sidecar/knowledge-context.ts` | remote branch | `knowledgeFor\(` |
| `src/sidecar/server.ts` | `src/sidecar/knowledge-context.ts` | attach at start | `attachKnowledge\(` |
| `src/sidecar/shutdown.ts` | `src/sidecar/knowledge-context.ts` | shutdown flush | `flushOnShutdown\(` |
| `src/sidecar/session-routes.ts` | `src/sidecar/knowledge-context.ts` | session-end flush | `flushOnSessionEnd\(` |
| `src/knowledge/client/payload.ts` | `src/retrieval/paths.ts` | D11 | `normalizePaths\(` |
| `src/knowledge/client/resolve.ts` | `src/project/portable-id.ts` | D6 id | `portableProjectId\(` |
| `src/memory/migrations.ts` | `src/memory/migrations-v17.ts` | runner | `migrateV17` |

## Implementation Notes (worker, 2026-12-18)

Self-decided during implementation (within the approved deviations):

- **`src/memory/types.ts`**: `DB_CONSTANTS.SCHEMA_VERSION` 16 → 17 (needed for V17; outside the owned files). `migrations-v16.test.ts` now asserts `>= 16`.
- **`instructions-loaded` does not send `recordUse`** (Task 11 said three callers). Its search is a title-equality dedupe lookup whose hits are never shown to the model, so counting them as used would inflate `use_count`. Its test asserts the flag is absent; `pre-edit-guide` and the OpenCode engine's `getPreEditGuide` send it.
- **Context ids are handles**: every `#<id> [` line of the server's session-context text is rewritten to its handle, so an id copied from a restored context can never name a local row.
- **`/memory/stats` stays local** (the route carries no project); remote stats are available as `client.stats(route)`, and `memory_maintain stats` appends the knowledge:admin note but does not fetch remote stats (remote maintenance is Phase 6, per the approval).
- **Shutdown flush**: wired into the session-aware shutdown (`shutdown.ts`, ≤ 5 s before `store.close()`); `stopSidecar` detaches the client. The CLI's SIGTERM handler (`src/cli/commands/sidecar.ts`, not owned) still stops immediately; queued rows are durable and sent at the next start's drain.
- **Bug fixed in Task 3's client**: `/timeline` returns index rows; `KnowledgeHttp.timeline` parsed them as full observations (regression test added).
- **Review fixes (spec-review)**: update/delete refuse a handle whose route no longer has the issuing principal scope (url + bearer), as get/timeline already did; both now go remote first and touch the local copy only after success or queueing (a refusal leaves everything and returns null/false, never a 500); thin mode applies whenever a server is configured (was: only `SENTINAL_KNOWLEDGE_MODE=remote`).
- **Related search keeps de-duplicating by id** (Task 9 said `(project, id)`): routed results carry handles, which are unique per local DB, so remote ids from different servers can never collide in the merge, while a local id seen under two projects is the same row (the existing `memory_search scope` test proves this dedupe). Changing the key would have altered local behaviour.
- **Carry-overs to Phase 6**: per-route stats in `memory_maintain stats` and server-side maintenance; a flush in the CLI SIGTERM handler; queued patch/delete rows drain to the route's *current* url (the scope check happens when they are queued, not again when they drain).
- **File split for length**: `backend.ts` (core + add), `backend-rows.ts` (get/update/delete), `backend-read.ts` (search/context/timeline/stats).

## Progress Tracking

- [x] Task 1: Migration V17 (Wave 1)
- [x] Task 2: Client config, project-local rule, tokens (Wave 1)
- [x] Task 3: Typed `/v1` HTTP client (Wave 1)
- [x] Task 4: Resolution + discovery + association cache (Wave 2)
- [x] Task 5: Outbox, drainer, sweep, flushAll (Wave 2)
- [x] Task 6: Send payload (D11 paths + visibility) (Wave 2)
- [x] Task 7: Read cache + RemoteKnowledgeBackend (Wave 3)
- [x] Task 8: Sidecar integration (Wave 4)
- [x] Task 9: memory_maintain + related search in remote mode (Wave 4)
- [x] Task 10: Local-mode invariance + end-to-end client proof (Wave 5)
- [x] Task 11: Hook callers record usage (Wave 5)

**Total Tasks:** 11 | **Completed:** 11 | **Remaining:** 0

## Implementation Tasks

### Task 1: Migration V17

**Objective:** Add the client tables and columns without changing any existing row.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/memory/migrations-v17.ts`
- Modify: `src/memory/migrations.ts`
- Test: `src/memory/migrations-v17.test.ts`

**Key Decisions / Notes:**

- `observations`: `visibility TEXT` (NULL = default at send time), `remote_id INTEGER`, `uid TEXT`; partial unique index on `uid WHERE uid IS NOT NULL`; index on `remote_id`.
- `outbox(id INTEGER PK, route TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('create','patch','delete')), uid TEXT, target_remote_id INTEGER, payload TEXT NOT NULL, local_id INTEGER, attempts INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER NOT NULL, last_error TEXT, created_at INTEGER NOT NULL, CHECK(uid IS NOT NULL OR target_remote_id IS NOT NULL))` with a unique index on `(route, kind, COALESCE(uid, ''), COALESCE(target_remote_id, 0))`. `ensureOutboxTable(db)` is exported so `<OUTBOX_DIR>/outbox.db` gets the same DDL.
- `knowledge_handles(handle INTEGER PRIMARY KEY, route TEXT NOT NULL, project_id TEXT NOT NULL, remote_id INTEGER, uid TEXT, local_id INTEGER, shared INTEGER NOT NULL DEFAULT 0, UNIQUE(route, remote_id), UNIQUE(route, uid))`; the first handle is `2^40` (seeded through `sqlite_sequence`-free `MAX(handle)` logic in the store, not AUTOINCREMENT).
- `knowledge_sync_state(project_path TEXT, route TEXT, project_id TEXT, watermark_id INTEGER NOT NULL, created_at INTEGER, PRIMARY KEY(project_path, route))`.
- `knowledge_cache(key TEXT PK, route TEXT, project_id TEXT, etag TEXT, body TEXT NOT NULL, fetched_at INTEGER NOT NULL)`.
- `remote_observations(route TEXT, remote_id INTEGER, project_id TEXT NOT NULL, uid TEXT, type TEXT, title TEXT, author TEXT, visibility TEXT, timestamp INTEGER, file_paths TEXT, content TEXT, fetched_at INTEGER NOT NULL, PRIMARY KEY(route, remote_id))`.
- One transaction, guarded with `hasColumn`/`hasSqliteObject`, records 17 only after verification; never throws out of the constructor (pattern of V16).

**Definition of Done:**

- [ ] V17 on a fresh DB and on a copy of a V16 DB: tables/columns exist, existing rows unchanged, new columns NULL
- [ ] Re-running is a no-op; `schema_version` contains 17
- [ ] `ensureOutboxTable` on an empty separate DB creates the table

**Verify:** `bun test src/memory/migrations-v17.test.ts src/memory/migrations.test.ts`

### Task 2: Client config, project-local rule, tokens

**Objective:** Load and validate the D10 server list, visibility defaults and credentials.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/protocol/client-config.ts`, `src/knowledge/client/config.ts`, `src/knowledge/client/token.ts`
- Test: `src/knowledge/client/config.test.ts`, `src/knowledge/client/token.test.ts`

**Key Decisions / Notes:**

- `knowledge.json` (`SENTINAL_KNOWLEDGE_CONFIG` else `$SENTINAL_HOME/knowledge.json`): `{ servers: [{ name, url, token | tokenEnv | tokenFile | login: true, match?: {projectIds?, origins?}, defaultNamespace?, visibility? }], visibility?: { autoCapture?: "private"|"team", default?: "team"|"private", byType?: Record<type, vis> }, trustProjectIdFiles?, associationTtlMs? }`. Exactly one credential source per server (zod refine); names unique; url `https:` or loopback `http:`.
- Implicit server `env` from `SENTINAL_KNOWLEDGE_URL` (+ `_TOKEN`, `_TOKEN_FILE`, `_NAMESPACE`), appended after configured servers (name `env`).
- `SENTINAL_KNOWLEDGE_MODE`: `local` → `{servers: []}`; `remote`/`auto` (default) → as configured.
- Project-local `<workspace>/.sentinal/knowledge.json`: only `{ server: "<name>" }`; any `url`, `token`, `tokenEnv`, `tokenFile`, `login` key → `ProjectConfigError` (hard error, surfaced as a notification, project stays local). Honoured only when the named server's `match` covers the project (project id or origin glob on `displayName`); a server without `match` never honours it. Servers accept `discover?: boolean` (default true).
- Invalid user config → `{servers: [], errors}`; never throws.
- `bearerFor(server, {env, readFile, home})`: token, `env[tokenEnv]`, `tokenFile` contents (trimmed), or the login store `$SENTINAL_HOME/knowledge-tokens/<name>.json` `{accessToken, expiresAt?}` (expired → none). Phase 6 writes that file. Errors never include the token.

**Definition of Done:**

- [ ] Valid config, implicit env server, mode `local`, duplicate names, two credentials → expected results
- [ ] Project-local file with `url`/`token*`/`login` → hard error; with `server` honoured only when `match` covers the repo
- [ ] All four bearer sources tested; error messages contain no token

**Verify:** `bun test src/knowledge/client/config.test.ts src/knowledge/client/token.test.ts`

### Task 3: Typed `/v1` HTTP client

**Objective:** One client per route with timeouts, retry with jitter, compatibility check and typed errors.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/client/http.ts`
- Test: `src/knowledge/client/http.test.ts`

**Key Decisions / Notes:**

- `KnowledgeHttp` methods: `meta()`, `locate(ids)`, `createObservation(pid, body)`, `getObservations(pid, ids)`, `patchObservation`, `deleteObservation`, `search(pid, req, {timeoutMs})`, `context`, `sessionContext(pid, req, {etag})` → `{status: 200, body, etag} | {status: 304}`, `timeline`, `stats`. Responses validated with the protocol schemas.
- Timeout per call (default 5 s; search caller passes 300 ms), retry on network errors/502/503/504/429 for idempotent calls and `createObservation` (uid makes it idempotent), max 2 retries, full jitter backoff (injected `random`).
- `ensureCompatible()`: memoized `/v1/meta`; `protocol !== 1` → `KnowledgeHttpError("INCOMPATIBLE")`; records `embeddingModel` for logs.
- `Accept-Encoding: gzip` header; Bun's `fetch` keeps the connection alive (`keepalive: true`).
- `KnowledgeHttpError {status, code (ErrorCode | "NETWORK" | "TIMEOUT" | "INCOMPATIBLE"), detail, writableNamespaces}`; messages pass through `redactSecrets`.
- `httpFor(server)`: registry keyed by server name → one instance per route; route health (`down until <t>` after a network failure, exponential, cleared on success, `onReconnect` callback).

**Definition of Done:**

- [ ] Against the fake app: meta, locate, create (201/200 replay), search, session-context 200 then 304 with the ETag
- [ ] Retries: 503 twice then 201 → one created row; timeout → `TIMEOUT`; 401 → no retry
- [ ] `protocol: 2` meta → `INCOMPATIBLE`; no error text contains the bearer

**Verify:** `bun test src/knowledge/client/http.test.ts`

### Task 4: Resolution + discovery + association cache

**Objective:** `resolveProject(projectKey)` per D10, memoized per job, cached on disk with a TTL.
**Dependencies:** Task 2, Task 3
**Wave:** 2

**Files:**

- Create: `src/knowledge/client/associations.ts`, `src/knowledge/client/resolve.ts`
- Test: `src/knowledge/client/associations.test.ts`, `src/knowledge/client/resolve.test.ts`

**Key Decisions / Notes:**

- Portable id: `portableProjectId(projectKey, {env})` where `env` is `process.env` minus only `SENTINAL_PROJECT_ID` (trust settings kept) unless `projectKey` equals the launch project (`canonicalProjectKey(process.cwd())` captured at client creation, injectable). `pidl_` → `null` result plus one `local-id` notification.
- Order: (1) association cache `$SENTINAL_HOME/knowledge-associations.json` `{[projectId]: {server, namespace, at}}` (TTL default 24 h, atomic write); (2) `POST /v1/locate` on candidates (servers whose `match` hits first, then the rest, skipping `discover: false` servers whose `match` does not cover the project) — exactly one hit → associate; (3) the only server whose `match` hits, or the only configured server → `{server, namespace: defaultNamespace ?? null, viaAutoAssign: true}`; (4) otherwise `{unresolved: true, candidates}`.
- Project-local selection (Task 2) restricts candidates to that server when honoured.
- Per-job memo: one resolution per project per process (unresolved memoized for 5 min so a later config change is seen); locate failures (network) do not memoize `unresolved`.
- `markUnassigned(projectId)` (from a 409 on write) → project becomes local-only for this process; one notification via an injected `notify(source, projectPath, message)`.

**Definition of Done:**

- [ ] Cached hit avoids network; locate single hit associates and caches; two hits → unresolved with both candidates
- [ ] Only-server fallback; `match` ordering; `SENTINAL_PROJECT_ID` applies only to the launch project
- [ ] `pidl_` and unresolved raise one notification each per project

**Verify:** `bun test src/knowledge/client/resolve.test.ts src/knowledge/client/associations.test.ts`

### Task 5: Outbox, drainer, sweep, flushAll

**Objective:** Durable queue of failed writes that drains on reconnect/interval/session end/shutdown.
**Dependencies:** Task 1, Task 3
**Wave:** 2

**Files:**

- Create: `src/knowledge/client/outbox.ts`, `src/knowledge/client/drain.ts`
- Test: `src/knowledge/client/outbox.test.ts`, `src/knowledge/client/drain.test.ts`

**Key Decisions / Notes:**

- `openOutbox({db, dir})`: `SENTINAL_KNOWLEDGE_OUTBOX_DIR` → `<dir>/outbox.db` via `ensureOutboxTable`, else the memory DB.
- Kinds: `create`, `patch`, `delete`, with the merge/supersede rules of "Design Rules → Outbox rules". `enqueue`, `due(now, limit)`, `markSent`, `markFailed(err)` (backoff `min(2^attempts * 1 s, 10 min)` + jitter), `pending(route?, projectId?)` for read-your-writes, `count()`.
- `drainOutbox({outbox, httpFor, now, deadline})`: sends due rows in id order per route; success → delete row and set `observations.remote_id` (when `local_id` is set and the row lives in the memory DB); 409 `PROJECT_UNASSIGNED` → keep row, `markUnassigned`; other 4xx (except 408/429) → park with `last_error`, `next_attempt_at = +∞` (reported by `remaining`); network/5xx → backoff and stop that route for this pass.
- `sweepUnsynced({store, routes})`: for each routed project in `knowledge_sync_state`, rows with `id > watermark_id AND remote_id IS NULL` (SQL), then filtered in code by `!outbox.hasCreate(route, uid)` → conditional uid assignment + re-read, handle, enqueue `create`. The watermark is recorded when a project is first associated (Task 7), so pre-existing rows are left to Phase 6's `push`.
- `flushAll({timeout})`: sweep, then drain repeatedly until empty or deadline → `{sent, remaining}`.

**Definition of Done:**

- [ ] Enqueue/backoff/park semantics; separate-dir outbox file is created
- [ ] Every outbox rule tested: patch merged into queued create, patch+patch merged, delete cancels queued create, delete supersedes patches, uid-only patch waits for its create
- [ ] Two concurrent uid assignments (write path + sweep) end with one uid and one server row
- [ ] Drain against the fake app: sent rows deleted and `remote_id` set; a replayed uid is not duplicated server-side
- [ ] Sweep enqueues only rows above the watermark; `flushAll` returns `{sent, remaining}` and respects the timeout

**Verify:** `bun test src/knowledge/client/outbox.test.ts src/knowledge/client/drain.test.ts`

### Task 6: Send payload (D11)

**Objective:** Turn a local observation into an `ObservationCreate` that never leaks absolute paths and carries the right visibility.
**Dependencies:** Task 2
**Wave:** 2

**Files:**

- Create: `src/knowledge/client/payload.ts`
- Test: `src/knowledge/client/payload.test.ts`

**Key Decisions / Notes:**

- `normalizePaths` with `repoRoots = [projectKey (main checkout), workspace?]` and `home = homedir()` on title, content and every file path (metadata string values too, shallowly).
- `visibilityFor(obs, cfg, server)`: explicit `observations.visibility` > server `visibility` > user `visibility` > built-in default (auto-captured = `metadata.source` starts with `auto-capture` and type `error`/`fix` → `private`, else `team`).
- Truncation to protocol limits; citations `{lines: {start,end}}` → `lines: [start, end]`; `displayName` from the portable id; `namespace` hint = association/`defaultNamespace` when present.
- Validated with `ObservationCreateSchema` before return (a bug surfaces in tests, not on the server).

**Definition of Done:**

- [ ] `/Users/x/repo/src/a.ts` → `src/a.ts`, `/Users/x/other` → `~/other` in title, content, filePaths
- [ ] Visibility precedence table tested; auto-captured error/fix private by default
- [ ] Oversized content/metadata truncated; output passes the schema

**Verify:** `bun test src/knowledge/client/payload.test.ts`

### Task 7: Read cache + RemoteKnowledgeBackend

**Objective:** Remote implementations of every memory route, with the cache, SWR context and read-your-writes.
**Dependencies:** Task 4, Task 5, Task 6
**Wave:** 3

**Files:**

- Create: `src/knowledge/client/cache.ts`, `src/knowledge/client/backend.ts`, `src/knowledge/client/backend-read.ts`, `src/knowledge/client/index.ts`
- Test: `src/knowledge/client/cache.test.ts`, `src/knowledge/client/backend.test.ts`

**Key Decisions / Notes:**

- `ReadCache`: `knowledge_cache` (context bodies + ETags) and `remote_observations` (index rows and full rows; id → `(route, projectId)` map; `keywordSearch(projectId, query)` = case-insensitive token match over title/content for offline fallback).
- `addObservation(route, local obs)`: insert locally first (the caller's existing `service.addObservationDeduped`, with `uid` set via `UPDATE`), then send immediately; success → `remote_id`; failure → outbox. A deduplicated local hit (occurrences bump) is not re-sent. First association of a project writes its `knowledge_sync_state` watermark (`MAX(id)` before this write).
- `search`: network first with 300 ms timeout → map index rows to `SearchResult` (+ `author`, `visibility`, `remote: true`) and cache them; failure → local FTS for this project (own writes) + `keywordSearch` of cached remote rows. Pending outbox `create`s of the project whose title/content match are merged first (read-your-writes), de-duplicated by uid.
- `context` (restore): cached body for `(route, projectId, inputs)` → return it immediately and revalidate in the background with `If-None-Match` (SWR); no cache → await network (2 s budget); failure → local `restoreContext`. Markdown = `## Sentinal Memory Context` header + server `text` + pending outbox titles.
- Every routed result carries a handle as `id` and the server id as `remoteId` (Deviation 6).
- `get(ids)`: handles → `GET /observations?ids=` grouped by route/project (server records usage), cached as full rows; a pending handle (no remote id) reads the local row; ids < 2^40 local; unknown handles omitted. `update`/`delete` of a handle → write-through PATCH/DELETE + outbox rules; a `shared` (server-`deduped`) handle never sends a remote DELETE.
- `timeline`, `stats`: remote when the project is routed, else local.
- `index.ts`: `createKnowledgeClient({store, service, env, fetch, now, notify, launchProject})` → `{enabled, routeFor(projectKey), backend, flushAll, drain, start(), stop(), prefetch(projectKey)}`; `enabled === false` when no server is configured (no I/O at all).

**Definition of Done:**

- [ ] Against the fake app: add → remote row with `author: alice`, `visibility` per default; local row has `uid` + `remote_id`
- [ ] Search offline → cached + local results within 300 ms budget; pending outbox writes appear once
- [ ] Context: second call sends `If-None-Match` and serves the cache on 304; offline serves cache or local restore
- [ ] `get` of a handle hits the server; of a local id stays local; a local id equal to some remote id never reaches the server
- [ ] `delete` of a pending handle cancels the queued create; of a `deduped` handle sends no remote DELETE

**Verify:** `bun test src/knowledge/client/cache.test.ts src/knowledge/client/backend.test.ts`

### Task 8: Sidecar integration

**Objective:** Memory routes go remote for routed projects; boot prefetch, drain interval, session-end and shutdown flushes; thin client; usage on restore and opt-in search.
**Dependencies:** Task 7
**Wave:** 4

**Files:**

- Create: `src/sidecar/knowledge-context.ts`
- Modify: `src/sidecar/memory-routes.ts`, `src/sidecar/server.ts` (deviation 1), `src/sidecar/shutdown.ts` (deviation 1), `src/sidecar/session-routes.ts` (deviation 1)
- Test: `src/sidecar/knowledge-context.test.ts`, `src/sidecar/memory-routes-remote.test.ts`

**Key Decisions / Notes:**

- `attachKnowledge(ctx, opts?)` stores the client in a `WeakMap<SidecarContext, KnowledgeClient>` (no `SidecarContext` type change); returns `{thin: boolean}`. `server.ts`: `const k = attachKnowledge(ctx)`, and `startBackgroundVectorInit(ctx, vectorEnabled && !k.thin)`.
- `knowledgeFor(ctx, projectKey)` → route or null. In `memory-routes.ts`, each handler asks first; null → existing code path unchanged. For a non-routed project in thin mode, the first request starts the vector init lazily.
- Drain interval 30 s (`unref`), drain on reconnect (`onReconnect`), `flushOnSessionEnd` (≤ 3 s), `flushOnShutdown` (≤ 5 s) before `store.close()`.
- Usage: `/context` (local path) records `service.recordUse` for ids parsed from `^#(\d+) \[` lines; `/memory/search` records usage of returned ids when `body.recordUse === true`.
- Notifications through `ctx.store.insertNotification` with `projectPath` and sources `knowledge-unresolved` / `knowledge-unassigned` / `knowledge-config`.

**Definition of Done:**

- [ ] Sidecar with fake server: `/observation`, `/memory/search`, `/context`, `/memory/get` go remote for a routed project and stay local for another
- [ ] Session end flush sends a queued write; shutdown flush runs before the store closes
- [ ] Thin mode: vector init not started at boot; starts on first non-routed request
- [ ] `/context` local restore bumps `use_count` of rendered ids; `/memory/search` only with `recordUse`

**Verify:** `bun test src/sidecar/knowledge-context.test.ts src/sidecar/memory-routes-remote.test.ts src/sidecar/`

### Task 9: memory_maintain + related search in remote mode

**Objective:** Maintenance and the related fan-out respect remote routing.
**Dependencies:** Task 4
**Wave:** 4

**Files:**

- Modify: `src/memory/maintain-mcp-tools.ts`, `src/memory/related-search.ts`
- Test: `src/memory/maintain-mcp-tools.test.ts`, `src/memory/related-search.test.ts`

**Key Decisions / Notes:**

- Maintain (deviation 3): when servers are configured, `decay`/`prune` exclude rows of projects with `knowledge_sync_state` (routed) and append "Server-side maintenance for <route> requires knowledge:admin on the server"; `stats` appends per-route stats for the launch project when routed.
- Related search: merge de-duplicates by `(project, id)` instead of `id` (remote ids from different servers/projects may collide); results carry the project name as today. Each per-project search already goes through the sidecar, which routes it.

**Definition of Done:**

- [ ] Same id from two projects both kept; local behaviour unchanged when no server
- [ ] Maintain in remote mode leaves routed rows untouched and reports the server note

**Verify:** `bun test src/memory/maintain-mcp-tools.test.ts src/memory/related-search.test.ts`

### Task 10: Local-mode invariance + end-to-end client proof

**Objective:** Prove local mode is unchanged and the full write/outage/drain cycle works.
**Dependencies:** Task 8, Task 9
**Wave:** 5

**Files:**

- Create: `src/knowledge/client/local-mode.test.ts`, `src/knowledge/client/e2e.test.ts`, `src/knowledge/client/pg.test.ts`

**Key Decisions / Notes:**

- Local mode: temp `SENTINAL_HOME`, no config; a global fetch spy; every memory route through `SidecarClient` → zero calls; `attachKnowledge(...).thin === false`; responses equal those of a sidecar run without `attachKnowledge`, except the listed intentional differences (V17 schema, usage on `/context`, usage on `recordUse`).
- E2E: real `Bun.serve` around `makeApp()`; two clients with different `SENTINAL_HOME` and workspace paths but the same origin → second sees the first's team observation; server stopped → writes queue, `flushAll` after restart sends them, `remaining: 0`.
- `pg.test.ts`: same cycle against Phase 2's Postgres server, skipped without `SENTINAL_TEST_PG_URL`.

**Definition of Done:**

- [ ] Local-mode test: 0 network calls; existing `src/memory` and `src/sidecar` suites pass unchanged
- [ ] E2E cycle green; pg test skips with a reason locally

**Verify:** `bun test src/knowledge/client/`

### Task 11: Hook callers record usage

**Objective:** Carry-over from Phase 10: hook searches count as use.
**Dependencies:** Task 8
**Wave:** 5

**Files:**

- Modify: `src/sidecar/client-routes-memory.ts`, `src/hooks/pre-edit-guide.ts`, `src/hooks/instructions-loaded.ts`, `src/opencode/engine/helpers.ts` (deviation 2)
- Test: `src/hooks/pre-edit-guide.test.ts`, `src/hooks/instructions-loaded.test.ts`, `src/opencode/engine/helpers.test.ts`

**Key Decisions / Notes:**

- Add optional `recordUse?: boolean` to `memorySearch` opts; the three callers pass `recordUse: true`. Old sidecars ignore it.

**Definition of Done:**

- [ ] Each caller's test asserts `recordUse: true` is sent
- [ ] `bun run typecheck:plugin` clean

**Verify:** `bun test src/hooks/pre-edit-guide.test.ts src/hooks/instructions-loaded.test.ts src/opencode/engine/ && bun run typecheck:plugin`
