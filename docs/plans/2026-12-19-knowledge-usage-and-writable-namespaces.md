# Knowledge Server: Usage Endpoint and Writable-Namespace Listing Implementation Plan

Created: 2026-12-19
Status: IN_PROGRESS
Approved: Yes
Iterations: 0
Worktree: No
Type: Feature

## Summary

**Goal:** Close two Phase 6 follow-ups of the distributed knowledge server: a dedicated usage
endpoint for search hits (reads stop counting as uses), and a caller-scoped namespace listing
that replaces the client's guessed list in `knowledge assign` / `push`, plus a
`sentinal knowledge namespaces` command.

**Architecture:**

- **Usage.** Server: `POST /v1/projects/{pid}/usage {ids}` → `{marked}`, backed by a new
  storage method `markUsed(ps, ids)` (use count, last-used time, D11 auto-promotion).
  `GET …/observations?ids=` becomes a plain read. Client: `recordRemoteUse` calls the new
  endpoint.
- **Namespaces.** Server: `GET /v1/namespaces?access=&project=` lists the existing namespaces the
  caller holds that access to, using the same `can()` as every other decision. Client: `assign`
  and `push` prompts use it, and a new CLI command prints it.

**Tech Stack:** Bun, TypeScript, zod 4, Bun.SQL (Postgres storage), in-memory storage, commander.

## Scope

### In Scope

- Protocol schemas for both endpoints; capabilities `usage`, `namespaces` in `/v1/meta`.
- Storage contract `markUsed(ps, ids): Promise<number>` (memory + Postgres); `getObservations`
  loses its `markUsed` option.
- Routes: `POST /v1/projects/{pid}/usage` (read access to the project) and
  `GET /v1/namespaces` (any authenticated caller; never names a namespace the caller cannot
  read).
- Client: `http.markUsed`, `http.namespaces`; `recordRemoteUse` → usage endpoint;
  `writableNamespaces` (assign/push prompts) → the server listing.
- CLI: `sentinal knowledge namespaces [--access read|write|admin] [--server <name>] [--project
<id>] [--json]`.
- Docs: `docs/knowledge-server.md` (CLI table, Limits), `README.md` CLI list, the master plan's
  Deferred follow-ups, `.sentinal/rules/sentinal-knowledge-server.md`.

### Out of Scope

- **Backward compatibility with older servers or clients** (user decision 2026-12-19: nobody
  runs the knowledge server yet; client and server ship in the same release). No fallback to
  `GET ?ids=` for usage, nor to the old union for namespaces.
- Listing namespaces that do not exist yet (a wildcard writer may still type a new name; the
  assignment endpoint decides, as today).
- New MCP tools (tool counts and shipped prose stay unchanged).
- The OIDC discovery allow-list (follow-up 4, its own PR).

## Context for Implementer

- **Patterns to follow:**
  - Routes are `{method, path, handle(ctx)}` objects: `src/knowledge/server/routes/observations.ts`
    (`at()` builds `/v1/projects/{pid}…`; `read(ctx)` resolves read access and returns
    `{ok, ps}` or a 404 response). Registered in `src/knowledge/server/app.ts` (route list
    around line 161).
  - Validation: `parseBody(ctx.req, Schema)` / `parseValue(queryObject(ctx.url), Schema)`
    from `src/knowledge/server/http.ts`.
  - Authorization: always `can(principal, action, ns, projectId?)` from
    `src/knowledge/auth/authorize.ts` — never read `principal.scopes`/`namespaces` directly
    (they omit per-namespace grants).
  - The admin listing (`GET /v1/admin/namespaces`, `routes/admin-namespaces.ts:66`) already
    filters `namespaceInfo` by `can(p, "read", n.name)`; the new listing uses
    `storage.listNamespaces(scope)` (`project-access.ts:165` does the same for D9).
  - Client HTTP: `src/knowledge/client/http.ts` (`getObservations` at :121),
    `http-sync.ts:179` (`adminNamespaces`). CLI subcommands: `src/cli/commands/knowledge.ts`
    (commander wiring, e.g. `dead-letters` at :105) + engines in `src/cli/commands/knowledge/*.ts`
    with `cli-fixture.ts` for tests.
- **Gotchas:**
  - ⛔ The `Bun.SQL` rule (`src/knowledge/server/HA.md`): every statement on a request path runs
    in `withScope` / `sql.begin`. `markUsed` reuses the existing UPDATE + `autoPromoteUsed` from
    `getObservations` (`storage/pg/observations.ts:176-194`) inside one `withScope`.
  - `storage/pg/guards.test.ts:54` asserts auto-promotion is reachable only from the
    author-scoped markUsed path: keep `autoPromoteUsed` called only from `markUsed`.
  - `storage/pg/schema-v3.pg.test.ts:143` checks markUsed never takes the `projects` row lock —
    switch it to the new method.
  - Visibility: the UPDATE is filtered by `VIS` (the caller's visible rows) — ids the caller cannot
    see are not marked and are not counted in `marked` (no existence leak: same 200 shape).
  - The isolation suites (`server/testing/isolation-cases.ts`, run on memory and Postgres)
    enumerate every project route; add `POST …/usage` with scope `read`.
  - `memory_get` → `backend-rows.ts:83` uses `http.getObservations`; after this change it no
    longer counts as a use (intended).
- **Domain context:** `use_count` feeds D11 auto-promotion: a namespace may set
  `auto_promote_threshold`, and an author's private row used that often becomes team
  (`storage/pg/team.ts:76`). Counting every read inflated that.

## Assumptions

- No deployed users (user, 2026-12-19) — no compatibility shims — Tasks 2–5.
- `storage.listNamespaces(scope)` returns every namespace of the tenant
  (`project-access.ts:165`) — Task 3.
- `can(p, action, ns, projectId)` covers flat namespaces, grants and wildcard grants, and project
  restriction (`authorize.ts:103`) — Task 3.
- Search and context responses already cache their rows client-side (`backend-read.ts:150,219`)
  — Task 4.
- Search ranking does not read `use_count`/`last_used_at` from GET-marked rows in a way tests pin
  (grep of `server/search/` finds no use) — Task 2.

## Testing Strategy

- Unit/contract: storage contract (`storage/contract.ts`, `contract-team.ts`) runs on memory and
  Postgres; route tests in `server/routes/observations.test.ts` and a new
  `server/routes/namespaces.test.ts`; isolation suites; client `http.test.ts`, `assign.test.ts`,
  `backend-team` tests; CLI engine test with `cli-fixture.ts`.
- Postgres tests in a throwaway pgvector container (`SENTINAL_TEST_PG_URL`).
- Full `bun test`, typecheck, plugin typecheck, eslint, prettier before the PR.

## Risks and Mitigations

| Risk                                                                 | Likelihood | Impact | Mitigation                                                                                    |
| -------------------------------------------------------------------- | ---------- | ------ | --------------------------------------------------------------------------------------------- |
| Listing leaks namespaces a caller cannot read                        | Low        | High   | Filter with `can(p, access, ns, project)`; access `read` is the floor; isolation test case     |
| `marked` count reveals ids of rows the caller cannot see             | Low        | Medium | Count only rows updated under `VIS`; test with another author's private row (counts 0)       |
| A wildcard writer's prompt shows no namespace when the tenant has none | Medium     | Low    | Prompt keeps free entry; CLI prints "none" and says the assignment endpoint decides new names |

## Pre-Mortem

1. **Auto-promotion silently stops** (Task 2) → Trigger: `contract-team.ts` auto-promote cases
   fail or pass only because they still call `getObservations` with `markUsed`; they must call
   `markUsed`.
2. **Usage never reaches the server** (Task 4) → Trigger: a client test shows `recordRemoteUse`
   firing but no `POST …/usage` in the fake server's request log.
3. **The listing disagrees with what assignment accepts** (Task 3) → Trigger: a namespace listed
   for `access=write` is refused by `PUT …/assignment` in the route test.

## Execution Waves

**Wave 1** — protocol + storage (parallel): disjoint files (`protocol/*` vs `server/storage/*`).
**Wave 2** — server routes and client HTTP/backends (parallel): routes touch `server/routes`,
`server/app.ts`, `server/testing`; the client touches `src/knowledge/client/*` only.
**Wave 3** — CLI command: needs the client methods.
**Wave 4** — docs.

## Goal Verification

### Truths

1. `src/knowledge/server/routes/observations.ts` contains `at("/usage")` and its GET
   `?ids=` handler no longer passes `markUsed`.
2. `POST /v1/projects/{pid}/usage {"ids":[id]}` answers 200 `{"marked":1}` and the row's
   `useCount` is 1; another author's private id answers `{"marked":0}` (route test).
3. `GET /v1/namespaces?access=write` lists exactly the namespaces `can(p,"write",ns)` allows;
   an outsider sees none of `secret-ns` (route + isolation tests).
4. `src/knowledge/client/backend-team.ts` `recordRemoteUse` calls `http.markUsed`.
5. `src/knowledge/client/assign.ts` `writableNamespaces` calls `http.namespaces` and no longer
   calls `adminNamespaces`.
6. `sentinal knowledge namespaces --access write` prints the writable list (CLI test).

### Artifacts

| Artifact                                         | Provides                     | Exports                                          |
| ------------------------------------------------ | ---------------------------- | ------------------------------------------------ |
| `src/knowledge/protocol/namespaces.ts`           | listing + usage schemas      | `NamespacesQuerySchema`, `UsageRequestSchema`, … |
| `src/knowledge/server/routes/namespaces.ts`      | `GET /v1/namespaces`         | `namespaceListRoutes`                            |
| `src/knowledge/server/storage/pg/observations.ts` | Postgres `markUsed`          | `markUsed`                                       |
| `src/cli/commands/knowledge/namespaces.ts`       | `knowledge namespaces` engine | `runNamespaces`                                  |

### Key Links

| From                                    | To                         | Via            | Pattern                    |
| --------------------------------------- | -------------------------- | -------------- | -------------------------- |
| `src/knowledge/server/app.ts`           | `routes/namespaces.ts`     | route list     | `namespaceListRoutes`      |
| `src/knowledge/client/backend-team.ts`  | `client/http.ts`           | usage call     | `\.markUsed\(`             |
| `src/knowledge/client/assign.ts`        | `client/http-sync.ts`      | listing call   | `\.namespaces\(`           |
| `src/cli/commands/knowledge.ts`         | `knowledge/namespaces.ts`  | commander      | `runNamespaces`            |

## Progress Tracking

- [x] Task 1: Protocol schemas + capabilities (Wave 1)
- [x] Task 2: Storage `markUsed`; reads stop counting (Wave 1)
- [x] Task 3: Server routes — usage + namespace listing (Wave 2)
- [x] Task 4: Client — usage call + server-listed namespaces (Wave 2)
- [x] Task 5: `sentinal knowledge namespaces` (Wave 3)
- [ ] Task 6: Docs (Wave 4)
      **Total Tasks:** 6 | **Completed:** 5 | **Remaining:** 1

## Implementation Tasks

### Task 1: Protocol schemas + capabilities

**Objective:** Wire contracts for both endpoints, shared by client and server.
**Dependencies:** None
**Wave:** 1

**Files:**

- Create: `src/knowledge/protocol/namespaces.ts`
- Modify: `src/knowledge/protocol/index.ts` (re-export)
- Test: `src/knowledge/protocol/server-protocol.test.ts`

**Key Decisions / Notes:**

- `UsageRequestSchema = {ids: int positive [1..100]}` (strict), `UsageResponseSchema =
{marked: int ≥ 0}`.
- `NamespacesQuerySchema = {access: "read"|"write"|"admin" (default read), project?:
PROJECT_ID_RE}`; `NamespacesResponseSchema = {namespaces: NamespaceSchema[]}` (sorted names).
- Capabilities `usage`, `namespaces` are added in Task 3 (`server/routes/meta.ts` `CAPABILITIES`).

**Definition of Done:**

- [ ] Schemas reject >100 ids, 0 ids, an unknown access value and a malformed project id
- [ ] Exported from `protocol/index.ts`

**Verify:** `bun test src/knowledge/protocol/`

### Task 2: Storage `markUsed`; reads stop counting

**Objective:** A dedicated storage write for usage; `getObservations` becomes a pure read.
**Dependencies:** None
**Wave:** 1

**Files:**

- Modify: `src/knowledge/server/storage/types.ts`, `src/knowledge/server/storage/memory.ts`,
  `src/knowledge/server/storage/pg/observations.ts`, `src/knowledge/server/storage/pg/storage.ts`,
  `src/knowledge/server/storage/pg/schema-v3.ts` (comments: markUsed is the usage write, not a
  read path), `src/knowledge/server/routes/observations.ts` (the GET `?ids=` handler drops
  `{ markUsed: true }` — its only caller, so the tree typechecks after this task)
- Test: `src/knowledge/server/storage/contract.ts`, `src/knowledge/server/storage/contract-team.ts`,
  `src/knowledge/server/storage/pg/guards.test.ts`,
  `src/knowledge/server/storage/pg/schema-v3.pg.test.ts`

**Key Decisions / Notes:**

- `markUsed(ps, ids): Promise<number>` — dedupes ids; Postgres: `UPDATE … SET use_count =
use_count + 1, last_used_at = now() WHERE id = ANY($1) AND project_id = $2 AND ${VIS}
RETURNING id` then `autoPromoteUsed(tx, sql, ps, ids)` in one `withScope`; returns the row
  count. Memory storage mirrors it (visible rows only, then its auto-promote).
- `getObservations(ps, ids)` drops the `opts.markUsed` parameter in both storages and the type.
- Contract: marking twice → `useCount` 2; another author's private row → 0 marked, unchanged;
  auto-promote cases call `markUsed`.

**Definition of Done:**

- [ ] Storage contract passes on memory and Postgres
- [ ] `guards.test.ts` and `schema-v3.pg.test.ts` reference `markUsed` (the method) and pass
- [ ] `getObservations` has no `markUsed` option anywhere (`rg "markUsed: true"` finds none)

**Verify:** `bun test src/knowledge/server/storage/` (with `SENTINAL_TEST_PG_URL`)

### Task 3: Server routes — usage + namespace listing

**Objective:** Expose both endpoints with the server's usual access rules.
**Dependencies:** Task 1, Task 2
**Wave:** 2

**Files:**

- Create: `src/knowledge/server/routes/namespaces.ts`, `src/knowledge/server/routes/namespaces.test.ts`
- Modify: `src/knowledge/server/routes/observations.ts` (adds the usage route; Task 2 already
  removed the GET's marking), `src/knowledge/server/routes/observations.test.ts`,
  `src/knowledge/server/app.ts`, `src/knowledge/server/routes/meta.ts` (capabilities),
  `src/knowledge/server/testing/isolation-cases.ts`, `src/knowledge/auth/authorize.ts`
  (generalize the existing `writableNamespaces` helper to an access level)

**Key Decisions / Notes:**

- `POST at("/usage")`: `parseBody(UsageRequestSchema)` → `read(ctx)` (same 404 for unknown or
  invisible projects) → `storage.markUsed` → `json({marked})`. GET `?ids=` calls
  `getObservations(ps, ids)` without marking.
- `GET /v1/namespaces`: parse query → `scope = scopeOf(p)`, `ensureTenantOnce`
  (`project-access.ts:43,57`) → `listNamespaces(scope)` → filter with the helper in
  `authorize.ts:116` (today `writableNamespaces(p, candidates)`, used by the 409), generalized to
  `namespacesWith(p, access, candidates, project?)` = `can(p, "read", ns)` **and** `can(p, access,
ns, project)`; the 409 keeps calling it with `write`, so the two lists cannot drift → sorted
  names. Every route authenticates before its handler (`app.ts:213`). Needs only authentication (no scope check up front: a caller with no
  access gets `[]`).
- Isolation case `POST …/usage` with scope `read`; namespaces test covers flat, grants, wildcard,
  project-restricted tokens, and agreement with `PUT …/assignment` (a listed write namespace is
  accepted).

**Definition of Done:**

- [ ] Usage: 200 `{marked:1}` + `useCount` 1; invisible id → `{marked:0}`; unknown project → 404;
      read-only token allowed; >100 ids → 400
- [ ] GET `?ids=` leaves `useCount` unchanged
- [ ] Listing returns exactly the allowed namespaces per access level; never `secret-ns` to an
      outsider; `/v1/meta` capabilities include `usage` and `namespaces`
- [ ] Isolation suites pass (memory + Postgres)

**Verify:** `bun test src/knowledge/server/` (with `SENTINAL_TEST_PG_URL`)

### Task 4: Client — usage call + server-listed namespaces

**Objective:** The sidecar's client reports usage through the new endpoint and offers the
server's writable list.
**Dependencies:** Task 1
**Wave:** 2

**Files:**

- Modify: `src/knowledge/client/http.ts` (`markUsed`), `src/knowledge/client/http-sync.ts`
  (`namespaces`), `src/knowledge/client/backend-team.ts` (`recordRemoteUse`),
  `src/knowledge/client/assign.ts` (`writableNamespaces`), `src/cli/commands/knowledge/assign.ts`
  (its only caller, :84)
- Test: `src/knowledge/client/http-sync.test.ts`, `src/knowledge/client/assign.test.ts`
  (:121-133 pin the old union — rewritten), `src/cli/commands/knowledge/assign.test.ts`, and the
  client test covering `recordRemoteUse` (remote search / context)

**Key Decisions / Notes:**

- `recordRemoteUse`: background `http.markUsed(pid, ids ≤ 100, {timeoutMs: 3000, retries: 0})`,
  never awaited, errors swallowed (as today). Dropping the GET loses nothing offline: search and
  context responses already put their rows into the cache before recording use
  (`backend-read.ts:150`, `:219`).
- `writableNamespaces(server, http, projectId)` → `http.namespaces({access: "write", project})`;
  on error returns `[]`; the prompt keeps free entry. **Behaviour change:** the prompt no longer
  offers the server's `defaultNamespace`, a 409's `writableNamespaces` or the cached
  association — only what the server lists (a writable default is listed anyway). Update the doc
  comment (Deviation 9 resolved). `push` has no prompt of its own: an unresolved project goes
  through the `assign` flow (`push.ts:9-11`), so it needs no change.

**Definition of Done:**

- [ ] Fake server sees `POST /v1/projects/{pid}/usage` with the hit ids after a recorded search
- [ ] Assign prompt lists exactly the server's writable namespaces; no `adminNamespaces` call
- [ ] Client tests pass

**Verify:** `bun test src/knowledge/client/ src/cli/commands/knowledge/`

### Task 5: `sentinal knowledge namespaces`

**Objective:** Print the namespaces the caller can read/write/admin on a server.
**Dependencies:** Task 4
**Wave:** 3

**Files:**

- Create: `src/cli/commands/knowledge/namespaces.ts`, `namespaces.test.ts`
- Modify: `src/cli/commands/knowledge.ts`

**Key Decisions / Notes:**

- Options: `--access <read|write|admin>` (default `write` — the question users ask; the
  endpoint's own default is `read`, both documented), `--server <name>` (default: every
  configured server), `--project <id>` (default: the current project's resolved id when it has
  one), `--json`. Output per server: `name: ns1, ns2` or `name: none`; unreachable/unauthorized
  servers print the reason and make the exit code 1.
- Follow the `servers` / `status` engines' structure and `cli-fixture.ts` for tests.

**Definition of Done:**

- [ ] Prints the fake server's writable list; `--access admin` narrows it; `--json` is valid JSON
- [ ] Exit 1 with a message when a server is unreachable or rejects the token

**Verify:** `bun test src/cli/commands/knowledge/ src/cli/commands/knowledge.test.ts`

### Task 6: Docs

**Objective:** Document the endpoints and the command; close the follow-ups.
**Dependencies:** Task 5
**Wave:** 4

**Files:**

- Modify: `src/knowledge/server/HA.md` (:130 calls markUsed a read path),
  `docs/knowledge-server.md` (CLI table, Limits: remove the usage-marking note),
  `README.md` (knowledge CLI list), `docs/plans/2026-12-18-distributed-knowledge-server.md`
  (Deferred follow-ups: both done), `.sentinal/rules/sentinal-knowledge-server.md` (routes /
  client gotchas: usage endpoint, reads do not count)

**Definition of Done:**

- [ ] No doc still says usage goes through `GET /observations?ids=`
- [ ] `sentinal knowledge namespaces` in the CLI table and README
- [ ] Full `bun test`, typecheck, plugin typecheck, eslint, prettier clean

**Verify:** `bun test`; `bun run typecheck && bun run typecheck:plugin && bun run lint && bun run format:check`
